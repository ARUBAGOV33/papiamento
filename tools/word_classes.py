#!/usr/bin/env python3
"""Which words can be a verb, a noun, a pronoun ...? From printed evidence only.

The official word list gives a part of speech for 86 of its 16,218 words, and the
pos column holds only that. Other tables in this repository show more: a word with
a printed gerund or participle can be a verb, a country is a noun, mi is a pronoun.
build_dist.py adds this to words.jsonl in each release:

- word_class: what the word can be, with the codes of the pos column;
- word_class_evidence: the rows that show it (vfm-, nam-, ccl-, num-, cal- ids),
  or "AB2018" for a label the list itself prints.

It says what a word can be, not everything it can be: cushina has a printed
gerund, so it can be a verb, and it is a noun too.

    python3 tools/word_classes.py            how many words have evidence
    python3 tools/word_classes.py --review   verbs whose translation gives only a noun

Standard library only.
"""

import argparse
import collections
import csv
import glob
import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CLOSED = {"article": "art.", "pronoun": "pron.", "preposition": "prep.", "conjunction": "conh.", "verb": "v."}


def read(pattern):
    rows = []
    for path in sorted(glob.glob(os.path.join(ROOT, pattern))):
        with open(path, encoding="utf-8", newline="") as f:
            rows += csv.DictReader(f, delimiter="\t", quoting=csv.QUOTE_NONE)
    return [r for r in rows if r.get("status") != "deprecated"]


def word_classes():
    """word id -> [(class, evidence id), ...], each class once, in a fixed order."""
    words = read("lexicon/words/*/words.tsv")
    by_lemma = collections.defaultdict(list)
    for w in words:
        by_lemma[w["lemma"]].append(w["id"])
    found = collections.defaultdict(dict)

    def add(ids, cls, evidence):
        for i in ids:
            found[i].setdefault(cls, evidence)

    for w in words:
        if w["pos"]:
            add([w["id"]], w["pos"], "AB2018")
    for f in read("lexicon/verb-forms/*.tsv"):
        add([i for i in (f["word_id"], f["form_word_id"]) if i], "v.", f["id"])
    for n in read("lexicon/names/*.tsv"):
        if n["kind"] != "other":
            add([n["word_id"]], "s.", n["id"])
        if n["kind"] == "demonym":  # AB 2018 §9.3 g: un Frances, un biña Frances
            add([n["word_id"]], "adh.", n["id"])
    for c in read("lexicon/closed-classes/*.tsv"):
        if c["class"] in CLOSED:
            add(by_lemma[c["pap"]], CLOSED[c["class"]], c["id"])
    for n in read("lexicon/numbers/*.tsv"):
        if n["kind"] in ("cardinal", "ordinal"):
            add(by_lemma[n["pap"]], "num.", n["id"])
    for c in read("lexicon/calendar/*.tsv"):
        add(by_lemma[c["pap"]], "s.", c["id"])
    return dict((i, sorted(classes.items())) for i, classes in found.items())


def noun_only_verbs():
    """Words with a printed gerund or participle whose English gives no verb."""
    bases = set(f["word_id"] for f in read("lexicon/verb-forms/*.tsv"))
    return [w for w in read("lexicon/words/*/words.tsv")
            if w["id"] in bases and w["en"] and not any(s.startswith("to ") for s in w["en"].split("; "))]


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--review", action="store_true", help="list the verbs whose translation gives only a noun")
    a = ap.parse_args()
    if a.review:
        for w in noun_only_verbs():
            print("%s\t%s\t%s\t%s\t%s" % (w["id"], w["lemma"], w["en"], w["nl"], w["es"]))
        return
    classes = word_classes()
    total = len(read("lexicon/words/*/words.tsv"))
    print("%d of %d words have printed evidence of a word class" % (len(classes), total))
    for cls, n in collections.Counter(c for cs in classes.values() for c, _ in cs).most_common():
        print("  %-6s %d" % (cls, n))


if __name__ == "__main__":
    main()
