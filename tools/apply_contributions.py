#!/usr/bin/env python3
"""Bring review-board decisions from the contribution tool into the repo.

The contribution tool (tools/contribute/) keeps answers, sentences, ratings and
board decisions in its database on Cloudflare (D1). This script reads the decisions not
yet exported and writes them into the data files:

- word decisions (review, translate): the en/nl/es cells, translated_by,
  status, reviewed_by and notes of the row in lexicon/words/<L>/words.tsv;
- sentence decisions: a new row in corpus/parallel/pairs.tsv, or in
  eval/parallel/pairs.tsv when the prompt is held out;
- every person it credits gets a row in _meta/contributors.tsv (no email).

A row becomes reviewed only when a board member or maintainer with a GitHub
username decided it; otherwise it stays draft. Disputed decisions set the row
to disputed. Nothing is ever merged: the workflow opens one pull request, and
the board member named in reviewed_by approves it on GitHub.

One bad decision never stops the others. A decision it cannot write safely is
skipped and listed, and stays unexported:

- a word already reviewed in the repo;
- a translate decision on a word that has a translation by now;
- a reviewed word without any translation;
- a sentence with characters Aruban spelling does not allow;
- a person whose handle belongs to someone else in contributors.tsv;
- a person who does not want to be named but whose handle may show their name;
- anything else tools/validate.py refuses. The decisions are tried on a copy of
  the repo first.

A decision counts as exported when its pull request opens. If that pull request
is closed without merging, release-closed makes its decisions available again.

Usage:
    python3 tools/apply_contributions.py release-closed [--dry-run]           # (*) and GH_TOKEN
    python3 tools/apply_contributions.py fetch --out snapshot.json            # (*)
    python3 tools/apply_contributions.py apply --snapshot snapshot.json --dry-run
    python3 tools/apply_contributions.py apply --snapshot snapshot.json --summary pr-body.md --ids ids.json
    python3 tools/apply_contributions.py mark-exported --ids ids.json --pr-url URL   # (*)

(*) needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN. The token is read from
the environment only, sent only to Cloudflare's own API, and never printed.
Standard library only.
"""

import argparse
import datetime
import glob
import json
import os
import re
import shutil
import sys
import tempfile
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tools"))
import validate  # noqa: E402  (tools/validate.py: the same spelling rules, and the final say)

LANGS = ("en", "nl", "es")
CONTRIBUTORS = os.path.join("_meta", "contributors.tsv")
PAIRS = {"corpus": os.path.join("corpus", "parallel", "pairs.tsv"), "eval": os.path.join("eval", "parallel", "pairs.tsv")}
PROMPTS = {"corpus": os.path.join("corpus", "parallel", "prompts.tsv"), "eval": os.path.join("eval", "parallel", "prompts.tsv")}
NEUTRAL_HANDLE = re.compile(r"^contributor(-[0-9]+)?$")
PR_URL = re.compile(r"^https://github\.com/([^/]+/[^/]+)/pull/([0-9]+)$")
COMMIT_URL = re.compile(r"^https://github\.com/[^/]+/[^/]+/commit/[0-9a-f]{40}$")
# What phones type for quotes, dashes and three full stops.
PLAIN = {"\u2019": "'", "\u2018": "'", "\u02bc": "'", "\u201c": '"', "\u201d": '"', "\u201e": '"', "\u00ab": '"', "\u00bb": '"',
         "\u2013": "-", "\u2014": "-", "\u2010": "-", "\u2011": "-", "\u2026": "..."}


# --------------------------------------------------------------------------- TSV files

class Table(object):
    """A TSV file read as a header and rows of dicts; written back the same way."""

    def __init__(self, path):
        self.path = path
        with open(path, encoding="utf-8") as f:
            lines = f.read().split("\n")
        self.header = lines[0].split("\t")
        self.rows = [dict(zip(self.header, line.split("\t"))) for line in lines[1:] if line]
        self.changed = False

    def write(self, path=None):
        with open(path or self.path, "w", encoding="utf-8", newline="\n") as f:
            f.write("\t".join(self.header) + "\n")
            for r in self.rows:
                f.write("\t".join(r.get(h, "") for h in self.header) + "\n")


def clean(text):
    """NFC, plain quotes and dashes, no hidden characters, tabs or line breaks,
    single spaces. Hidden characters (zero-width, soft hyphen, text direction)
    come along when people paste, and the validator refuses them."""
    text = unicodedata.normalize("NFC", text or "")
    text = "".join(PLAIN.get(ch, ch) for ch in text)
    text = re.sub(r"\s+", " ", text)
    text = "".join(ch for ch in text if ch == " " or unicodedata.category(ch)[0] not in "CZ")
    return re.sub(r" {2,}", " ", text).strip()


def clean_gloss(text):
    return re.sub(r"\s*;\s*", "; ", clean(text)).strip("; ").strip()


def has_decision(row, decision):
    return re.search(r"\bcontribution tool decision %s\b" % decision["id"], row.get("notes", "")) is not None


def add_note(row, note):
    row["notes"] = "; ".join(n for n in (row.get("notes", ""), note) if n)


def accented_loans(root):
    path = os.path.join(root, "_meta", "allowlists", "accented-loans.txt")
    if not os.path.exists(path):
        return set()
    with open(path, encoding="utf-8") as f:
        return set(unicodedata.normalize("NFC", l.strip()) for l in f if l.strip() and not l.startswith("#"))


def spelling_problems(text, loans):
    """Words the validator (G3) would refuse in an Aruban sentence."""
    words = [validate.sentence_word(w) for w in text.split(" ")]
    return [w for w in words if any(ch not in validate.ARUBAN_ALLOWED for ch in w)
            and w not in loans and w.strip(".'-") not in loans]


def code(text):
    """Text from people as Markdown code, so it cannot mention or link anything."""
    return "`%s`" % str(text).replace("`", "'")


# --------------------------------------------------------------------------- the tool's database

DATABASE = "papiamento"        # as in tools/contribute/cloudflare/wrangler.jsonc
_database = {}                 # its address in Cloudflare's API, once looked up


def cloudflare(method, path, body=None):
    """One call to Cloudflare's API. Returns its result."""
    account, token = os.environ.get("CLOUDFLARE_ACCOUNT_ID", ""), os.environ.get("CLOUDFLARE_API_TOKEN", "")
    if not account or not token:
        raise SystemExit("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN must be set")
    base = os.environ.get("CLOUDFLARE_API_BASE_URL", "https://api.cloudflare.com/client/v4").rstrip("/")   # the tests have their own
    req = urllib.request.Request("%s/accounts/%s/d1/database%s" % (base, urllib.parse.quote(account, safe=""), path), method=method,
                                 data=json.dumps(body).encode("utf-8") if body is not None else None)
    req.add_header("Authorization", "Bearer " + token)
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            out = json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        # Never echo the address or the headers: they name the account and hold the token.
        raise SystemExit("Cloudflare refused to %s the tool's database: HTTP %d%s" % (
            "query" if body else "find", err.code, " (check CLOUDFLARE_API_TOKEN: it needs D1 Edit)" if err.code in (401, 403) else ""))
    except (urllib.error.URLError, ValueError) as err:
        raise SystemExit("Cloudflare's API did not answer: %s" % getattr(err, "reason", "not JSON"))
    if not out.get("success"):
        raise SystemExit("Cloudflare refused the request: %s" % "; ".join(str(e.get("message")) for e in out.get("errors", [])))
    return out["result"]


def d1(sql, *params):
    """Run one statement in the tool's database and return its rows."""
    if "path" not in _database:
        found = [d["uuid"] for d in cloudflare("GET", "?name=" + DATABASE) if d.get("name") == DATABASE]
        if len(found) != 1:
            raise SystemExit("There is no database %r in this Cloudflare account" % DATABASE)
        _database["path"] = "/%s/query" % found[0]
    return cloudflare("POST", _database["path"], {"sql": sql, "params": list(params)})[0]["results"]


def rows(sql, *params):
    """Rows with their JSON columns read. One that cannot be read is left as text: that
    decision is then skipped and named, and the others go on."""
    out = []
    for r in d1(sql, *params):
        for col in ("value", "flags_kept"):
            if r.get(col):
                try:
                    r[col] = json.loads(r[col])
                except ValueError:
                    pass
        out.append(r)
    return out


def pull_request_state(url):
    """open, merged or closed (closed without merging); None when GitHub does not say."""
    m = PR_URL.match(url or "")
    if not m:
        return None
    req = urllib.request.Request("https://api.github.com/repos/%s/pulls/%s" % m.groups())
    req.add_header("Accept", "application/vnd.github+json")
    if os.environ.get("GH_TOKEN"):
        req.add_header("Authorization", "Bearer " + os.environ["GH_TOKEN"])
    try:
        with urllib.request.urlopen(req, timeout=30) as res:
            pr = json.loads(res.read().decode("utf-8"))
    except (urllib.error.URLError, ValueError):
        return None
    return "merged" if pr.get("merged_at") else pr.get("state")


def release_closed(dry_run=False):
    """Make the decisions of sync pull requests that were closed unmerged available again."""
    by_url = {}
    for r in d1("select id, exported_in from decisions where exported_in is not null order by id"):
        by_url.setdefault(r["exported_in"], []).append(r["id"])
    released = 0
    for url, ids in sorted(by_url.items()):
        if pull_request_state(url) != "closed":
            continue
        released += len(ids)
        print("%s was closed without merging: %d decision(s) %s" % (url, len(ids), "would come back" if dry_run else "come back"))
        if not dry_run:
            d1("update decisions set exported_in = null, exported_at = null where exported_in = ?", url)
    return released


def fetch_snapshot():
    """Unexported decisions plus the profiles, sentences and ratings they need."""
    decisions = rows("select * from decisions where exported_in is null order by id")
    tids = set(d["translation_id"] for d in decisions if d.get("translation_id"))
    for d in decisions:
        if isinstance(d.get("value"), dict) and d["value"].get("translation_id"):
            tids.add(d["value"]["translation_id"])
    ids = json.dumps(sorted(tids))
    return {
        "profiles": rows("select id, handle, credit_name, credit, role, github, occupation, consent_version, created_at from profiles order by handle"),
        "decisions": decisions,
        "translations": rows("select * from translations where id in (select value from json_each(?)) order by id", ids) if tids else [],
        "ratings": rows("select * from ratings where translation_id in (select value from json_each(?)) order by id", ids) if tids else [],
    }


# --------------------------------------------------------------------------- apply

class Run(object):
    def __init__(self, root, snapshot, batch_date):
        self.root = root
        self.snap = snapshot
        self.batch = "contrib-" + batch_date
        self.profiles = dict((p["id"], p) for p in snapshot.get("profiles", []))
        self.translations = dict((t["id"], t) for t in snapshot.get("translations", []))
        self.ratings = snapshot.get("ratings", [])
        self.loans = accented_loans(root)
        self.word_files = [Table(p) for p in sorted(glob.glob(os.path.join(root, "lexicon", "words", "*", "words.tsv")))]
        self.reindex()
        self.contributors = Table(os.path.join(root, CONTRIBUTORS))
        self.pairs = dict((k, Table(os.path.join(root, p))) for k, p in PAIRS.items())
        self.prompt_split = {}
        for split, path in PROMPTS.items():
            for r in Table(os.path.join(root, path)).rows:
                self.prompt_split[r["id"]] = split
        self.exported = []      # decision ids written
        self.done = []          # (decision, line for the summary)
        self.present = []       # (decision, line): already in the data, only to be marked
        self.skipped = []       # (decision, reason)
        self.new_people = []
        self.renamed = []       # handles whose credit name changed
        self.reviewers = set()

    def reindex(self):
        self.word_tables = dict((r["id"], (t, r)) for t in self.word_files for r in t.rows)

    # people -------------------------------------------------------------

    def contributor_row(self, handle=None, github=None):
        for r in self.contributors.rows:
            if handle and r["handle"].casefold() == handle.casefold():
                return r
            if github and r.get("github") and r["github"].casefold() == github.casefold():
                return r
        return None

    def credit(self, person_id):
        """The handle to credit for a person, adding them to contributors.tsv if needed."""
        p = self.profiles.get(person_id)
        if p is None:
            raise ValueError("person %s is not in the tool's profiles" % person_id)
        existing = self.contributor_row(handle=p["handle"])
        if existing is not None:
            if p.get("github") and existing.get("github") and existing["github"].casefold() != p["github"].casefold():
                raise ValueError("handle %r is already used in _meta/contributors.tsv by GitHub user %s"
                                 % (p["handle"], existing["github"]))
            if not p.get("github") and existing.get("github"):
                raise ValueError("handle %r belongs to GitHub user %s in _meta/contributors.tsv, not to this person"
                                 % (p["handle"], existing["github"]))
            return existing["handle"]
        by_github = self.contributor_row(github=p.get("github")) if p.get("github") else None
        if by_github is not None:
            return by_github["handle"]
        if not p.get("credit") and not p.get("github") and not NEUTRAL_HANDLE.match(p["handle"]):
            raise ValueError("a contributor does not want to be named, but their handle may show their name; "
                             "give them a neutral handle in the tool (contributor-N)")
        row = {"handle": p["handle"], "credit_name": self.credit_name(p),
               "github": p.get("github") or "", "role": p.get("role", "contributor"),
               "licence_words": "CC-BY-4.0", "licence_sentences": "CC0-1.0",
               "consent": p.get("consent_version", ""), "joined": (p.get("created_at") or "")[:10], "notes": ""}
        self.contributors.rows.append(row)
        self.contributors.rows.sort(key=lambda r: r["handle"])
        self.contributors.changed = True
        self.new_people.append(row)
        return row["handle"]

    @staticmethod
    def credit_name(profile):
        return clean(profile.get("credit_name", "")) if profile.get("credit") else ""

    def follow_credit_settings(self):
        """Someone who changed their name, or no longer wants to be named, sees
        that in the next sync, also when none of their answers are in it."""
        for p in self.snap.get("profiles", []):
            row = None if p.get("github") else self.contributor_row(handle=p["handle"])
            if row and not row.get("github") and row["credit_name"] != self.credit_name(p):
                row["credit_name"] = self.credit_name(p)
                self.contributors.changed = True
                self.renamed.append(row["handle"])

    def board(self, decision):
        """(handle, GitHub username or '') of the board member who decided."""
        handle = self.credit(decision["board_id"])
        p = self.profiles[decision["board_id"]]
        return handle, p.get("github") or ""

    def already(self, what, where):
        """The data has this decision (marking it exported failed last time): only mark it."""
        self.found = "%s: already in %s" % (what, where)
        return self.found

    # words --------------------------------------------------------------

    def apply_word(self, d):
        hit = self.word_tables.get(d.get("word_ref"))
        if hit is None:
            raise ValueError("%s is not a word in lexicon/words" % d.get("word_ref"))
        table, row = hit
        if has_decision(row, d):
            return self.already(row["id"], "lexicon/words")
        if row["status"] == "reviewed":
            raise ValueError("%s %s is already reviewed in the repo" % (row["id"], row["lemma"]))
        if d["kind"] == "translate" and any(row[l] for l in LANGS) and d["outcome"] == "reviewed":
            raise ValueError("%s %s has a translation in the repo by now" % (row["id"], row["lemma"]))
        board_handle, github = self.board(d)
        note = "contribution tool decision %s" % d["id"]
        if d["outcome"] == "disputed":
            row["status"] = "disputed"
            row["reviewed_by"] = ""
            add_note(row, note + ": the two answers differ")
            table.changed = True
            return "%s %s: disputed" % (row["id"], row["lemma"])

        value = d.get("value") or {}
        by, kept, changed = [], [], []
        for lang in LANGS:
            v = value.get(lang)
            if not isinstance(v, dict):
                continue
            text = clean_gloss(v.get("value", ""))
            source = v.get("from")
            if text != row[lang]:
                if source == "machine":
                    raise ValueError("%s: the %s value is marked as the machine draft but differs from it" % (row["id"], lang))
                row[lang] = text
            if not text:
                continue
            if source == "machine":
                kept.append(lang.upper())
                continue
            changed.append(lang.upper())
            people = [board_handle] if source == "board" else [self.credit(pid) for pid in (source or [])]
            for h in people:
                if h not in by:
                    by.append(h)
        if not any(row[l] for l in LANGS):
            raise ValueError("%s %s has no translation, so there is nothing to review" % (row["id"], row["lemma"]))
        row["translated_by"] = "; ".join(by + (["machine"] if kept else []))
        if github:
            row["status"], row["reviewed_by"] = "reviewed", github
            self.reviewers.add(github)
        else:
            row["status"], row["reviewed_by"] = "draft", ""
            note += " (decided by %s, who has no GitHub username yet, so the row stays draft)" % board_handle
        if kept and changed:
            note += "; %s confirmed as machine draft, %s corrected" % (", ".join(kept), ", ".join(changed))
        add_note(row, note)
        table.changed = True
        return "%s %s: %s, %s" % (row["id"], row["lemma"], row["status"],
                                  " / ".join("%s %s" % (l.upper(), code(row[l])) for l in LANGS if row[l]))

    # sentences ----------------------------------------------------------

    def next_pair_id(self):
        taken = [int(r["id"][4:]) for t in self.pairs.values() for r in t.rows if re.match(r"^par-[0-9]{6}$", r["id"])]
        return "par-%06d" % (max(taken, default=0) + 1)

    def apply_sentence(self, d):
        tr = self.translations.get(d.get("translation_id"))
        if tr is None:
            raise ValueError("sentence %s is missing from the snapshot" % d.get("translation_id"))
        split = self.prompt_split.get(tr["prompt_ref"])
        if split is None:
            raise ValueError("prompt %s is not in corpus/ or eval/ prompts.tsv" % tr["prompt_ref"])
        value = d.get("value") or {}
        text = clean(value.get("text") or tr["text"])
        source = value.get("from", tr["person_id"])
        bad = spelling_problems(text, self.loans)
        if bad:
            raise ValueError("%s: Aruban spelling does not allow %s; the board should correct it in the tool"
                             % (tr["prompt_ref"], ", ".join(repr(b) for b in bad)))
        table = self.pairs[split]
        if any(has_decision(r, d) or (r["prompt_id"] == tr["prompt_ref"] and r["pap"] == text) for r in table.rows):
            return self.already(tr["prompt_ref"], PAIRS[split])
        board_handle, github = self.board(d)
        author = board_handle if source == "board" else self.credit(source)
        # Credit the people who checked the sentence the board chose. That can be a
        # correction of the rated one, and nobody checked what the board wrote itself.
        chosen = None if source == "board" else self.translations.get(value.get("translation_id") or tr["id"], tr)
        checked = []
        for r in sorted(self.ratings, key=lambda r: r["id"]):
            if chosen and r["translation_id"] == chosen["id"] and r["verdict"] == "good" and r["person_id"] != chosen["person_id"]:
                h = self.credit(r["person_id"])
                if h not in checked and h != author:
                    checked.append(h)
        flags = []
        for f in (chosen.get("flags_kept") if chosen else value.get("flags")) or []:
            fid = str((f.get("id") if isinstance(f, dict) else f) or "").split(":")[-1]
            if re.match(r"^(RULE_[A-Z0-9_]+|bar-[0-9]{4}|var-[0-9]{4})$", fid) and fid not in flags:
                flags.append(fid)
        note = "contribution tool decision %s" % d["id"]
        if d["outcome"] == "disputed":
            status, reviewed_by = "disputed", ""
            note += ": the board marked it disputed"
        elif github:
            status, reviewed_by = "reviewed", github
            self.reviewers.add(github)
        else:
            status, reviewed_by = "draft", ""
            note += " (decided by %s, who has no GitHub username yet, so the row stays draft)" % board_handle
        row = {"id": self.next_pair_id(), "prompt_id": tr["prompt_ref"], "pap": text, "translated_by": author,
               "checked_by": "; ".join(checked), "fix_of": "", "flags_kept": "; ".join(flags), "batch": self.batch,
               "licence": "CC0-1.0", "status": status, "reviewed_by": reviewed_by, "notes": note}
        table.rows.append(row)
        table.rows.sort(key=lambda r: (r["prompt_id"], r["id"]))
        table.changed = True
        return "%s %s in %s: %s, %s" % (row["id"], tr["prompt_ref"], PAIRS[split], status, code(text))

    # run ------------------------------------------------------------------

    def run(self):
        self.follow_credit_settings()
        todo = [d for d in sorted(self.snap.get("decisions", []), key=lambda d: d["id"]) if not d.get("exported_in")]
        if not todo:
            return
        with tempfile.TemporaryDirectory() as tmp:
            # The validator reads files, so give it a copy of the repo to read.
            self.copy = os.path.join(tmp, "repo")
            shutil.copytree(self.root, self.copy, ignore=shutil.ignore_patterns(".git", "node_modules"))
            self.known_errors = self.validator_errors()
            self.add(todo)

    def add(self, decisions):
        """Apply decisions, leaving out any that the validator refuses: when a
        group fails, try its halves, down to the one decision that is wrong."""
        before = self.snapshot_state()
        for d in decisions:
            self.apply_one(d)
        errors = self.validator_errors() - self.known_errors
        if not errors:
            return
        self.restore_state(before)
        if len(decisions) == 1:
            self.skipped.append((decisions[0], "the validator refuses it: " + sorted(errors)[0]))
            return
        half = len(decisions) // 2
        self.add(decisions[:half])
        self.add(decisions[half:])

    def apply_one(self, d):
        # Work on copies first, so a decision that fails halfway leaves no trace.
        backup = self.snapshot_state()
        self.found = None
        try:
            line = self.apply_sentence(d) if d["kind"] == "sentence" else self.apply_word(d)
        except Exception as err:  # one odd answer must never stop everybody's export
            self.restore_state(backup)
            why = str(err) if isinstance(err, ValueError) else "it cannot be read (%s)" % type(err).__name__
            self.skipped.append((d, why))
            return
        self.exported.append(d["id"])
        (self.present if self.found else self.done).append((d, line))

    def validator_errors(self):
        for t in self.tables():
            t.write(os.path.join(self.copy, os.path.relpath(t.path, self.root)))
        return set("%s: %s" % (f.path, f.message) for f in validate.run(Path(self.copy)).findings if f.severity == validate.ERROR)

    def tables(self):
        return self.word_files + [self.contributors] + list(self.pairs.values())

    LISTS = ("new_people", "exported", "done", "present", "skipped")

    def snapshot_state(self):
        return ([(t, [dict(r) for r in t.rows], t.changed) for t in self.tables()],
                dict((name, list(getattr(self, name))) for name in self.LISTS), set(self.reviewers))

    def restore_state(self, backup):
        tables, lists, reviewers = backup
        for t, rows, changed in tables:
            t.rows, t.changed = [dict(r) for r in rows], changed
        self.reindex()
        for name in self.LISTS:
            setattr(self, name, list(lists[name]))
        self.reviewers = set(reviewers)

    def write(self):
        for t in self.tables():
            if t.changed:
                t.write()

    def summary(self):
        lines = ["Decisions made by the review board in the contribution tool (`tools/contribute/`), exported by `tools/apply_contributions.py` (batch `%s`)." % self.batch, ""]
        if self.reviewers:
            lines += ["**Approval needed from:** %s. GOVERNANCE.md: the person named in `reviewed_by` must approve this pull request." % ", ".join("@" + g for g in sorted(self.reviewers)), ""]
        lines += ["## Written (%d)" % len(self.done), ""]
        lines += ["- %s (decision %s)" % (line, d["id"]) for d, line in self.done] or ["- nothing"]
        if self.present:
            lines += ["", "## Already in the data (%d): only marked as exported" % len(self.present), ""]
            lines += ["- %s (decision %s)" % (line, d["id"]) for d, line in self.present]
        if self.new_people:
            lines += ["", "## New in `_meta/contributors.tsv` (%d)" % len(self.new_people), ""]
            lines += ["- `%s`%s, %s" % (r["handle"], " (%s)" % code(r["credit_name"]) if r["credit_name"] else "", r["role"]) for r in self.new_people]
        if self.renamed:
            lines += ["", "Changed how these people are credited, as they asked in the tool: %s." % ", ".join(code(h) for h in self.renamed)]
        if self.skipped:
            lines += ["", "## Not exported (%d): fix in the tool, then they come in the next sync" % len(self.skipped), ""]
            lines += ["- decision %s: %s" % (d["id"], code(why)) for d, why in self.skipped]
        lines += ["", "Opened by the papiamento-sync GitHub App from the contribution tool's database. Rows stay `draft` unless a board member with a GitHub username decided them. Never merged automatically."]
        return "\n".join(lines) + "\n"


# --------------------------------------------------------------------------- CLI

def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("release-closed", help="make decisions available again when their pull request was closed without merging")
    c.add_argument("--dry-run", action="store_true", help="only show them")
    f = sub.add_parser("fetch", help="read unexported decisions from the tool's database into a JSON snapshot")
    f.add_argument("--out", required=True)
    a = sub.add_parser("apply", help="write a snapshot's decisions into the data files")
    a.add_argument("--snapshot", required=True)
    a.add_argument("--date", default=datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d"),
                   help="batch date, YYYY-MM-DD (default: today, UTC)")
    a.add_argument("--dry-run", action="store_true", help="report what would change; write nothing")
    a.add_argument("--summary", help="write the pull request body (Markdown) here")
    a.add_argument("--ids", help="write the exported decision ids (JSON) here")
    a.add_argument("--root", default=ROOT, help=argparse.SUPPRESS)
    m = sub.add_parser("mark-exported", help="record the pull request on the exported decisions")
    m.add_argument("--ids", required=True)
    m.add_argument("--pr-url", required=True, help="the pull request, or the commit that already has the decisions")
    args = ap.parse_args(argv)

    if args.cmd == "release-closed":
        print("%d decision(s) released" % release_closed(args.dry_run) if not args.dry_run
              else "dry run: %d decision(s) would be released" % release_closed(True))
        return 0

    if args.cmd == "fetch":
        snap = fetch_snapshot()
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump(snap, fh, indent=1)          # plain ASCII: also half an emoji can be written
        print("fetched %d unexported decision(s)" % len(snap["decisions"]))
        return 0

    if args.cmd == "mark-exported":
        with open(args.ids, encoding="utf-8") as fh:
            ids = json.load(fh)
        if not PR_URL.match(args.pr_url) and not COMMIT_URL.match(args.pr_url):
            raise SystemExit("--pr-url must be a GitHub pull request or commit URL")
        marked = d1("update decisions set exported_in = ?, exported_at = ? where exported_in is null and id in (select value from json_each(?)) returning id",
                    args.pr_url, datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"), json.dumps(ids))
        print("marked %d decision(s) as exported in %s" % (len(marked), args.pr_url))
        return 0

    with open(args.snapshot, encoding="utf-8") as fh:
        snap = json.load(fh)
    run = Run(args.root, snap, args.date)
    run.run()
    if not args.dry_run:
        run.write()
    if args.summary:
        with open(args.summary, "w", encoding="utf-8") as fh:
            fh.write(run.summary())
    if args.ids:
        with open(args.ids, "w", encoding="utf-8") as fh:
            json.dump(run.exported, fh)
    print("%s %d decision(s), %d already in the data, skipped %d, %d new contributor(s)%s" % (
        "would write" if args.dry_run else "wrote", len(run.done), len(run.present), len(run.skipped), len(run.new_people),
        " (dry run: no file changed)" if args.dry_run else ""))
    for d, why in run.skipped:
        print("  skipped decision %s: %s" % (d["id"], why))
    return 0


if __name__ == "__main__":
    sys.exit(main())
