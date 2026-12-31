"""Tests for tools/contribute/build_site.py: the parts that decide what the
published site may contain, and the words its checks know. They need neither
PyMuPDF nor the network.

Run from the repo root: python3 -m unittest discover -s tests -v
"""

import contextlib
import importlib.util
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

TOOL = Path(__file__).resolve().parent.parent / "tools" / "contribute" / "build_site.py"
_spec = importlib.util.spec_from_file_location("build_site", str(TOOL))
bs = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(bs)  # type: ignore[union-attr]


class TestConfig(unittest.TestCase):
    def test_demo_and_live(self):
        self.assertEqual(bs.site_config(False, "hello@example.org"), {"mode": "demo", "repo": bs.REPO_URL})
        cfg = bs.site_config(True)
        self.assertEqual(cfg, {"mode": "live", "repo": bs.REPO_URL})
        js = bs.config_js(cfg)
        self.assertEqual(json.loads(js.split("window.CONTRIB_CONFIG = ", 1)[1].rstrip().rstrip(";")), cfg)

    def test_contact_address_is_optional_and_checked(self):
        self.assertEqual(bs.site_config(True, " hello@example.org ")["contact"], "hello@example.org")
        for bad in ("hello", "a@b", "x@example.org?subject=y", "javascript:alert(1)@x.org"):
            with self.assertRaises(ValueError):
                bs.site_config(True, bad)

    def test_pages_talk_to_their_own_site_only(self):
        for rule in ("script-src 'self';", "connect-src 'self';", "form-action 'none';", "frame-ancestors 'none'"):
            self.assertIn(rule, bs.POLICY)
        self.assertNotIn("http", bs.POLICY)
        self.assertNotIn("unsafe-eval", bs.POLICY)
        self.assertIn("/*\n  Content-Security-Policy: " + bs.POLICY + "\n", bs.HEADERS)
        self.assertTrue(all(len(line) < 2000 for line in bs.HEADERS.split("\n")))    # Cloudflare's limit


class TestForward(unittest.TestCase):
    def test_the_old_address_sends_people_on(self):
        page = bs.forward_page("https://papiamento.example.workers.dev")
        self.assertIn('content="0; url=https://papiamento.example.workers.dev/"', page)
        self.assertIn("location.hash", page)

    def test_only_a_plain_address(self):
        for url in ("", "http://x.workers.dev", "https://x.workers.dev/app", "https://u:p@x.workers.dev", "https://x.workers.dev?x=1", 'https://x"><script>', "javascript:alert(1)"):
            with self.assertRaises(ValueError):
                bs.forward_page(url)


class TestFirstRound(unittest.TestCase):
    ROWS = [{"id": "pap-00000%d" % n} for n in range(1, 6)]
    SCORES = {"pap-000001": 1, "pap-000003": 9, "pap-000004": 5, "pap-000005": 9}

    def test_keeps_the_most_used_words_in_their_order(self):
        kept = bs.most_used(self.ROWS, self.SCORES, 3)
        self.assertEqual([w["id"] for w in kept], ["pap-000003", "pap-000004", "pap-000005"])

    def test_no_limit_keeps_everything(self):
        self.assertEqual(bs.most_used(self.ROWS, self.SCORES, None), self.ROWS)
        self.assertEqual(bs.most_used(self.ROWS, self.SCORES, 50), self.ROWS)


class TestKnownWords(unittest.TestCase):
    """The words that the "not in the AB 2018 word list" hint skips."""

    @classmethod
    def setUpClass(cls):
        # A full demo build without the catalog, the only part that needs PyMuPDF.
        stand_ins = {name: mock.MagicMock() for name in ("fitz", "PIL")}
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, stand_ins), \
                mock.patch.object(bs, "catalog", return_value=({"review": [], "translate": [], "prompts": []}, [])), \
                contextlib.redirect_stdout(io.StringIO()):
            assert bs.main(["--out", str(Path(tmp) / "site")]) == 0
            js = (Path(tmp) / "site" / "data" / "checks.js").read_text(encoding="utf-8")
        cls.checks = json.loads(js.split("window.CONTRIB_CHECKS = ", 1)[1].rstrip().rstrip(";"))
        cls.ab = set(cls.checks["ab_words"].split("\n"))

    def test_particle_and_clock_time_words_are_known(self):
        known = self.checks["known_words"].split("\n")
        self.assertIn("a", known)   # closed-classes/particles.tsv
        self.assertIn("or", known)  # numbers/times.tsv: 7 or

    def test_word_list_and_headword_marks_stay_the_word_list(self):
        self.assertFalse({"a", "or"} & self.ab)
        for b in self.checks["barbarismos"]:
            self.assertEqual(b["is_ab_headword"], b["wrong"].lower() in self.ab, b["id"])


if __name__ == "__main__":
    unittest.main()
