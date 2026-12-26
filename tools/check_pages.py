#!/usr/bin/env python3
"""Is every word printed on the page it cites, and is no word of the official list missing?

Compares the tables with the text of the PDFs in sources/pdf/:

- lexicon/words/: each headword is a line of the AB 2018 word list on the cited
  page, and each headword of that list has a row. Typos of the list that
  sources/errata.tsv corrects are allowed for;
- lexicon/verb-forms/: each form is on its page, in AB 2018 or in a book.

    python3 tools/check_pages.py        exit code 1 if anything differs

Needs PyMuPDF (python3 -m pip install pymupdf). It reads the PDF's own text, the
text the words were imported from. It catches a changed word, a wrong page and a
lost row, not a text that differs from what is printed: that needs eyes on the page.
"""

import collections
import csv
import functools
import glob
import os
import re
import sys
import unicodedata

import fitz  # PyMuPDF

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PLAIN = str.maketrans({"\u2019": "'", "\u2018": "'", "\u00ad": None, "\u2010": "-", "\u2013": "-", "\u00a0": " "})


def plain(text):
    return re.sub(r"\s+", " ", unicodedata.normalize("NFC", text).translate(PLAIN)).strip()


def read(pattern):
    rows = []
    for path in sorted(glob.glob(os.path.join(ROOT, pattern))):
        with open(path, encoding="utf-8", newline="") as f:
            for row in csv.DictReader(f, delimiter="\t", quoting=csv.QUOTE_NONE):
                row["file"] = os.path.relpath(path, ROOT)
                rows.append(row)
    return rows


def headword(line):
    """The headword of a printed line: abao/abou, admirado[admirador] and
    babysit (s.) [babysitter] all start with their headword. "" for the page
    header and for a line that only continues the one above."""
    if re.match(r"(Pagina \d+|Afkondigingsblad van Aruba .*|_+|\d+|[A-ZÑ])$", line) or line[0] in "[(":
        return ""
    return re.split(r"\s*[\[(/]", line)[0].strip()


def main():
    offsets = dict((s["id"], int(s["page_offset"] or 0)) for s in read("sources/sources.tsv"))
    list_offset = 47  # the word list has its own page numbers (_meta/conventions.md, Source and page)
    docs = {}

    @functools.lru_cache(maxsize=None)
    def lines(source, pdf_page):
        """The lines of a page, with an entry that runs over two lines put back together."""
        if source not in docs:
            docs[source] = fitz.open(os.path.join(ROOT, "sources", "pdf", source + ".pdf"))
        out = []
        for line in filter(None, map(plain, docs[source][pdf_page - 1].get_text().split("\n"))):
            if out and out[-1].count("[") > out[-1].count("]"):
                out[-1] = re.sub(r"-$", "", out[-1]) + line
            elif out and re.search(r"[a-zñ]-$", out[-1]):
                out[-1] = out[-1][:-1] + line
            else:
                out.append(line)
        return out

    problems = []
    # Typos of the list that we correct on purpose: (page, our word) -> what is printed.
    corrected = dict(((e["page"], headword(plain(e["correct"]))), headword(plain(e["printed"])))
                     for e in read("sources/errata.tsv")
                     if e["source"] == "AB2018" and "Vocabulario" in e["section"] and e["status"] == "reviewed")
    words = [w for w in read("lexicon/words/*/words.tsv") if w["status"] != "deprecated" and w["source"] == "AB2018"]
    pages = collections.defaultdict(list)
    for w in words:
        pages[int(w["page"])].append(w)
    for page in range(1, len(fitz.open(os.path.join(ROOT, "sources", "pdf", "AB2018.pdf"))) - list_offset + 1):
        printed = collections.Counter(filter(None, map(headword, lines("AB2018", page + list_offset))))
        for w in pages.get(page, []):
            lemma = plain(corrected.get((w["page"], w["lemma"]), w["lemma"]))
            if printed[lemma] > 0:
                printed[lemma] -= 1
            else:
                problems.append("%s: %s %r is not a headword on page %s of the AB 2018 word list" % (w["file"], w["id"], w["lemma"], page))
        problems += ["AB 2018 word list, page %s: %r has no row in lexicon/words/" % (page, l) for l in printed.elements()]

    forms = [f for f in read("lexicon/verb-forms/*.tsv") if f["status"] != "deprecated"]
    for f in forms:
        first, _, last = f["page"].partition("-")
        offset = list_offset if f["source"] == "AB2018" and not f["section"] else offsets[f["source"]]
        text = " ".join(l for n in range(int(first), int(last or first) + 1) for l in lines(f["source"], n + offset))
        if not re.search(r"(?<![\w'])%s(?![\w'])" % re.escape(plain(f["form"])), text):
            problems.append("%s: %s %r is not on page %s of %s" % (f["file"], f["id"], f["form"], f["page"], f["source"]))

    print("\n".join(problems[:50]))
    if len(problems) > 50:
        print("... and %d more" % (len(problems) - 50))
    print("page check: %d words and %d verb forms, %d problem(s)" % (len(words), len(forms), len(problems)))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
