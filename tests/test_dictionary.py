"""Tests for tools/build_dictionary.py and tools/word_classes.py on the real tables.

Run from the repo root: python3 -m unittest discover -s tests -v
"""

import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO / "tools"))
import build_dictionary as bd  # noqa: E402
import word_classes as wc  # noqa: E402


class DictionaryTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.out = Path(cls.tmp.name)
        bd.write(str(cls.out), "9.8.7")
        cls.ok = bd.accepted()
        cls.words = bd.read("lexicon/words/*/words.tsv")

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    def test_accepts_every_official_word(self):
        self.assertEqual([w["lemma"] for w in self.words if any(t not in self.ok for t in bd.TOKEN.findall(w["lemma"]))], [])

    def test_refuses_curacao_spellings(self):
        self.assertEqual([v["curacao"] for v in bd.read("lexicon/variants/*.tsv") if v["curacao"] in self.ok], [])

    def test_refuses_barbarismos_that_are_not_official_words(self):
        official = set(w["lemma"] for w in self.words)
        accepted = [b["wrong"] for b in bd.read("lexicon/barbarismos/*.tsv")
                    if all(t in self.ok for t in b["wrong"].split()) and not all(t in official for t in b["wrong"].split())]
        self.assertEqual(accepted, [])

    def test_endings(self):
        for word in ("casnan", "muchanan", "cumpr'e", "sunch'e", "bend'e", "bistie", "construye", "dun'ele", "bintitres"):
            self.assertIn(word, self.ok)
        for word in ("muchanannan", "kasnan", "cumprae", "educashon", "djaluna"):
            self.assertNotIn(word, self.ok)

    def test_files_fit_together(self):
        dic = (self.out / "pap_AW.dic").read_text(encoding="utf-8").splitlines()
        aff = (self.out / "pap_AW.aff").read_text(encoding="utf-8").splitlines()
        self.assertEqual(int(dic[0]), len(dic) - 1)
        self.assertEqual(len(dic) - 1, len(set(dic[1:])))
        for name in ("SFX N", "SFX V", "REP", "ICONV"):   # each block says how many lines follow
            block = [l for l in aff if l.startswith(name + " ")]
            self.assertEqual(int(block[0].split()[-1]), len(block) - 1, name)
        with zipfile.ZipFile(self.out / "papiamento-aruba.oxt") as z:
            self.assertEqual(z.read("pap_AW.dic").decode("utf-8").splitlines(), dic)

    @unittest.skipUnless(shutil.which("hunspell"), "hunspell is not installed (the Page check workflow has it)")
    def test_hunspell_agrees(self):
        good = sorted(w for w in self.ok if re.fullmatch(r"[a-zñA-Z']+", w))
        bad = ["kas", "educashon", "kome", "muchanannan", "cumprae", "djaluna"]
        run = lambda *args, words: subprocess.run(["hunspell", "-d", str(self.out / "pap_AW"), "-i", "UTF-8"] + list(args),
                                                  input="\n".join(words) + "\n", capture_output=True, text=True, env=dict(os.environ, LC_ALL="C.UTF-8"))
        self.assertEqual(run("-l", words=good).stdout.split(), [], "words it should accept")
        self.assertEqual(sorted(run("-l", words=bad).stdout.split()), sorted(bad))
        first = [l.split(": ")[1].split(", ")[0] for l in run("-a", words=["kas", "kome"]).stdout.splitlines() if l.startswith("&")]
        self.assertEqual(first, ["cas", "come"], "the Aruban form comes first")


class WordClassesTest(unittest.TestCase):
    def test_evidence_is_a_row_that_exists(self):
        ids = set(r["id"] for t in ("verb-forms", "names", "closed-classes", "numbers", "calendar") for r in wc.read("lexicon/%s/*.tsv" % t))
        words = set(w["id"] for w in wc.read("lexicon/words/*/words.tsv"))
        classes = wc.word_classes()
        self.assertGreater(len(classes), 4000)
        for word, found in classes.items():
            self.assertIn(word, words)
            for cls, evidence in found:
                self.assertTrue(evidence == "AB2018" or evidence in ids, evidence)

    def test_known_words(self):
        by_lemma = dict((w["lemma"], w["id"]) for w in wc.read("lexicon/words/*/words.tsv"))
        classes = wc.word_classes()
        self.assertIn("v.", dict(classes[by_lemma["cumpra"]]))
        self.assertIn("pron.", dict(classes[by_lemma["mi"]]))
        self.assertNotIn(by_lemma["cas"], classes)   # a house is a noun, but no page here says so


if __name__ == "__main__":
    unittest.main()
