"""Tests for tools/contribute/build_site.py: the parts that decide what the
published site may contain, and the words its checks know. They need neither
PyMuPDF nor the network.

Run from the repo root: python3 -m unittest discover -s tests -v
"""

import base64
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


def jwt(claims):
    body = base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip("=")
    return "eyJhbGciOiJIUzI1NiJ9." + body + ".signature"


class TestKeys(unittest.TestCase):
    def test_publishable_key_is_accepted(self):
        self.assertEqual(bs.check_publishable_key(" sb_publishable_abc-DEF_123 "), "sb_publishable_abc-DEF_123")

    def test_legacy_anon_key_is_accepted(self):
        key = jwt({"role": "anon"})
        self.assertEqual(bs.check_publishable_key(key), key)

    def test_secret_keys_are_refused_without_echoing_them(self):
        for key in ("sb_secret_abcdef123456", jwt({"role": "service_role"})):
            with self.assertRaises(ValueError) as ctx:
                bs.check_publishable_key(key)
            self.assertNotIn(key, str(ctx.exception))
            self.assertIn("never be published", str(ctx.exception))

    def test_anything_else_is_refused(self):
        for key in ("", "hello", "sb_publishable_", "sb_publishable_has space", "a.b.c"):
            with self.assertRaises(ValueError):
                bs.check_publishable_key(key)


class TestUrl(unittest.TestCase):
    def test_project_url(self):
        self.assertEqual(bs.check_url("https://abcdefghijklmnopqrst.supabase.co/"), "https://abcdefghijklmnopqrst.supabase.co")

    def test_refused_urls(self):
        for url in ("", "http://x.supabase.co", "https://x.supabase.co/rest/v1", "https://u:p@x.supabase.co",
                    "https://x.supabase.co?x=1", "javascript:alert(1)"):
            with self.assertRaises(ValueError):
                bs.check_url(url)


class TestConfig(unittest.TestCase):
    def test_demo_needs_nothing(self):
        self.assertEqual(bs.site_config(False, "", "")["mode"], "demo")

    def test_live_config_and_policy(self):
        cfg = bs.site_config(True, "https://abc.supabase.co", "sb_publishable_x1")
        self.assertEqual(cfg["mode"], "live")
        self.assertEqual(cfg["supabaseJs"], bs.VENDOR_PATH)
        js = bs.config_js(cfg)
        self.assertTrue(js.rstrip().endswith(";"))
        self.assertEqual(json.loads(js.split("window.CONTRIB_CONFIG = ", 1)[1].rstrip().rstrip(";")), cfg)
        policy = bs.csp(cfg)
        self.assertIn("script-src 'self';", policy)
        self.assertIn("connect-src 'self' https://abc.supabase.co wss://abc.supabase.co", policy)
        self.assertNotIn("unsafe-eval", policy)

    def test_live_without_values_fails(self):
        with self.assertRaises(ValueError):
            bs.site_config(True, "", "")

    def test_pinned_library(self):
        self.assertRegex(bs.SUPABASE_JS["version"], r"^\d+\.\d+\.\d+$")
        self.assertIn(bs.SUPABASE_JS["version"], bs.SUPABASE_JS["tarball"])
        self.assertTrue(bs.SUPABASE_JS["integrity"].startswith("sha512-"))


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
