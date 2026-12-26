"""Tests for tools/contribute/build_site.py: the parts that decide what the
published site may contain. They need neither PyMuPDF nor the network.

Run from the repo root: python3 -m unittest discover -s tests -v
"""

import base64
import importlib.util
import json
import unittest
from pathlib import Path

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

    def test_contact_address_is_optional_and_checked(self):
        self.assertNotIn("contact", bs.site_config(True, "https://abc.supabase.co", "sb_publishable_x1"))
        self.assertEqual(bs.site_config(True, "https://abc.supabase.co", "sb_publishable_x1", " hello@example.org ")["contact"], "hello@example.org")
        for bad in ("hello", "a@b", "x@example.org?subject=y", "javascript:alert(1)@x.org"):
            with self.assertRaises(ValueError):
                bs.site_config(True, "https://abc.supabase.co", "sb_publishable_x1", bad)

    def test_live_without_values_fails(self):
        with self.assertRaises(ValueError):
            bs.site_config(True, "", "")

    def test_pinned_library(self):
        self.assertRegex(bs.SUPABASE_JS["version"], r"^\d+\.\d+\.\d+$")
        self.assertIn(bs.SUPABASE_JS["version"], bs.SUPABASE_JS["tarball"])
        self.assertTrue(bs.SUPABASE_JS["integrity"].startswith("sha512-"))


class TestFirstRound(unittest.TestCase):
    ROWS = [{"id": "pap-00000%d" % n} for n in range(1, 6)]
    SCORES = {"pap-000001": 1, "pap-000003": 9, "pap-000004": 5, "pap-000005": 9}

    def test_keeps_the_most_used_words_in_their_order(self):
        kept = bs.most_used(self.ROWS, self.SCORES, 3)
        self.assertEqual([w["id"] for w in kept], ["pap-000003", "pap-000004", "pap-000005"])

    def test_no_limit_keeps_everything(self):
        self.assertEqual(bs.most_used(self.ROWS, self.SCORES, None), self.ROWS)
        self.assertEqual(bs.most_used(self.ROWS, self.SCORES, 50), self.ROWS)


if __name__ == "__main__":
    unittest.main()
