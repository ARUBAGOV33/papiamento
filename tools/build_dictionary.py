#!/usr/bin/env python3
"""Build a word list and a spell-check dictionary for Aruban Papiamento.

build_dist.py calls this for each release. To build them alone:

    python3 tools/build_dictionary.py --out some-folder
    python3 tools/build_dictionary.py kas casnan cumpr\\'e      is each word accepted?

What it writes:

- pap-AW-words.txt: every word form, one per line, for any program;
- pap_AW.dic and pap_AW.aff: a Hunspell dictionary (LibreOffice, Firefox, macOS ...);
- papiamento-aruba.oxt: the same dictionary as a LibreOffice extension.

The words come from the AB 2018 word list and the other lexicon tables: numbers,
days, names, verb forms, pronouns. Two endings are left to the dictionary's rules:
the plural -nan (casnan), and the pronoun e after a verb (cumpr'e, bistie). Curaçao
spellings and barbarismos are not in it; the dictionary suggests the Aruban form.

A spell checker accepts a word, it does not say that it fits: en, mayo and todo are
in the official list, so they are accepted here, and only the checker in
tools/contribute/ can advise on them.

Standard library only.
"""

import argparse
import csv
import glob
import os
import re
import sys
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "tools"))
import word_classes  # noqa: E402

LETTERS = "A-Za-zÀ-ÖØ-öø-ÿ"
TOKEN = re.compile(r"[%s](?:[%s'.-]*[%s])?" % (LETTERS, LETTERS, LETTERS))
# Short words with a dropped vowel that the books print (AB 2018 annex §10.1 to §11.2,
# pp. 33-35; m'a and b'a in Preposicion y Interheccion).
CONTRACTIONS = ["p'e", "m'e", "b'e", "bos'e", "m'a", "b'a", "n'"]

AFF = """# Aruban Papiamento (pap-AW), etymological spelling of AB 2018 no. 68
# Papiamento Open Data contributors, %(version)s, CC BY 4.0
# https://github.com/ARUBAGOV33/papiamento
SET UTF-8
LANG pap_AW
TRY aieornctsdulmpbghfkvyjwñzqxAIEORNCTSDULMPBGHFKVYJWÑZQX'-
WORDCHARS '-
ICONV 1
ICONV ’ '

# The plural: cas, casnan. And the noun before i, short for di: mashin'i cose, sop'i carni.
SFX N Y 7
SFX N 0 nan .
SFX N 0 'i [^aeiou]
SFX N a 'i a
SFX N e 'i e
SFX N i 'i i
SFX N o 'i o
SFX N u 'i u

# A verb and the pronoun e: cumpr'e, sunch'e, bistie, construye, and ele for two objects: dun'ele.
SFX V Y 13
SFX V a 'e a
SFX V e 'e e
SFX V i 'e i
SFX V o 'e o
SFX V u 'e u
SFX V a 'ele a
SFX V e 'ele e
SFX V i 'ele i
SFX V o 'ele o
SFX V u 'ele u
SFX V 0 e [^aeou]i
SFX V 0 le [^aeou]i
SFX V i ye [aeou]i
"""


def read(pattern):
    rows = []
    for path in sorted(glob.glob(os.path.join(ROOT, pattern))):
        with open(path, encoding="utf-8", newline="") as f:
            rows += csv.DictReader(f, delimiter="\t", quoting=csv.QUOTE_NONE)
    return [r for r in rows if r.get("status") != "deprecated"]


def entries():
    """word -> flags. N: takes -nan. V: takes the pronoun e."""
    words = read("lexicon/words/*/words.tsv")
    classes = word_classes.word_classes()
    forms = read("lexicon/verb-forms/*.tsv")
    form_ids = set(f["form_word_id"] for f in forms if f["form_word_id"])
    noun_too = set(w["id"] for w in word_classes.noun_only_verbs())
    out = {}

    def add(text, flags=""):
        for token in TOKEN.findall(text):
            out[token] = "".join(sorted(set(out.get(token, "")) | set(flags)))

    for w in words:
        kinds = set(c for c, _ in classes.get(w["id"], []))
        glosses = [s for s in w["en"].split("; ") if s]
        verb = ("v." in kinds and w["id"] not in form_ids) or any(s.startswith("to ") for s in glosses)
        # A word of a closed class, a gerund or participle, or a word we know only as a verb takes no plural.
        only_verb = verb and glosses and all(s.startswith("to ") for s in glosses) and w["id"] not in noun_too
        plural = not (only_verb or w["id"] in form_ids or kinds & {"art.", "pron.", "prep.", "conh.", "num.", "expr."})
        single = TOKEN.fullmatch(w["lemma"].rstrip("."))
        add(w["lemma"], ("N" if plural else "") + ("V" if verb else "") if single else "")
        add(w["alt"])
    for f in forms:
        add(f["form"])
    for table, column in (("closed-classes", "pap"), ("numbers", "pap"), ("calendar", "pap"), ("names", "name")):
        for r in read("lexicon/%s/*.tsv" % table):
            add(r[column])
    for c in CONTRACTIONS:
        out[c] = out.get(c, "")
    return out


def corrections(words):
    """What to suggest for a Curaçao spelling or a barbarismo that is not itself a word."""
    known = set(w.lower() for w in words)
    pairs = [(v["curacao"], v["aruba"]) for v in read("lexicon/variants/*.tsv")]
    pairs += [(b["wrong"], b["right"].split("; ")[0]) for b in read("lexicon/barbarismos/*.tsv")]
    return sorted(set((a, b) for a, b in pairs if " " not in a and a.lower() not in known))


def expand(word, flags):
    """Every form the .aff rules above make of one entry."""
    forms = [word]
    last, before = word[-1:], word[-2:-1]
    vowel = last in "aeiou"
    if "N" in flags:
        forms += [word + "nan", (word[:-1] if vowel else word) + "'i"]
    if "V" in flags and vowel:
        forms += [word[:-1] + "'e", word[:-1] + "'ele"]
        if last == "i":
            forms += [word[:-1] + "ye"] if before in "aeou" else [word + "e", word + "le"]
    return forms


def write(out, version):
    words = entries()
    os.makedirs(out, exist_ok=True)

    def save(name, text):
        with open(os.path.join(out, name), "w", encoding="utf-8", newline="\n") as f:
            f.write(text)

    plain = sorted(set(w for word in words for w in [word] + ([word + "nan"] if "N" in words[word] else [])), key=lambda w: (w.lower(), w))
    save("pap-AW-words.txt", "\n".join(plain) + "\n")
    rep = corrections(words)
    aff = AFF % {"version": version} + "\n# Curaçao spellings and barbarismos: suggest the Aruban form.\nREP %d\n" % len(rep)
    aff += "".join("REP ^%s$ %s\n" % (a, b.replace(" ", "_")) for a, b in rep)
    save("pap_AW.aff", aff)
    dic = "%d\n" % len(words) + "".join("%s%s\n" % (w, "/" + words[w] if words[w] else "") for w in sorted(words))
    save("pap_AW.dic", dic)

    extension = {
        "META-INF/manifest.xml": '<?xml version="1.0" encoding="UTF-8"?>\n<manifest:manifest xmlns:manifest="http://openoffice.org/2001/manifest">\n'
            ' <manifest:file-entry manifest:full-path="dictionaries.xcu" manifest:media-type="application/vnd.sun.star.configuration-data"/>\n</manifest:manifest>\n',
        "description.xml": '<?xml version="1.0" encoding="UTF-8"?>\n<description xmlns="http://openoffice.org/extensions/description/2006" xmlns:xlink="http://www.w3.org/1999/xlink">\n'
            ' <identifier value="aruba.papiamento.open-data.dictionary"/>\n <version value="%s"/>\n'
            ' <display-name><name lang="en">Papiamento (Aruba) spelling dictionary</name></display-name>\n'
            ' <publisher><name xlink:href="https://github.com/ARUBAGOV33/papiamento" lang="en">Papiamento Open Data contributors</name></publisher>\n</description>\n' % version,
        "dictionaries.xcu": '<?xml version="1.0" encoding="UTF-8"?>\n<oor:component-data xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" oor:name="Linguistic" oor:package="org.openoffice.Office">\n'
            ' <node oor:name="ServiceManager"><node oor:name="Dictionaries"><node oor:name="HunSpellDic_pap-AW" oor:op="fuse">\n'
            '  <prop oor:name="Locations" oor:type="oor:string-list"><value>%origin%/pap_AW.aff %origin%/pap_AW.dic</value></prop>\n'
            '  <prop oor:name="Format" oor:type="xs:string"><value>DICT_SPELL</value></prop>\n'
            '  <prop oor:name="Locales" oor:type="oor:string-list"><value>pap-AW</value></prop>\n'
            ' </node></node></node>\n</oor:component-data>\n',
        "pap_AW.aff": aff, "pap_AW.dic": dic,
    }
    with zipfile.ZipFile(os.path.join(out, "papiamento-aruba.oxt"), "w", zipfile.ZIP_DEFLATED) as z:
        for name in extension:  # a fixed date, so the same data gives the same file
            z.writestr(zipfile.ZipInfo(name, (2026, 1, 1, 0, 0, 0)), extension[name], zipfile.ZIP_DEFLATED)
    return len(words), len(plain)


def accepted():
    forms = set()
    for word, flags in entries().items():
        forms.update(expand(word, flags))
    return forms


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("words", nargs="*", help="words to look up")
    ap.add_argument("--out", help="folder to write the files into")
    a = ap.parse_args()
    if a.words:
        ok = accepted()
        for w in a.words:
            print("%s\t%s" % (w, "yes" if w in ok or w.lower() in ok or w[:1].lower() + w[1:] in ok else "no"))
    if a.out:
        print("%d entries, %d words in the plain list" % write(a.out, "development"))


if __name__ == "__main__":
    main()
