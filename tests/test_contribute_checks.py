"""Tests for what watches over the contribution tool: the two checks from outside
(tools/contribute/cloudflare/check_access.mjs and check_up.mjs), the alarm and the
publishing script, against stand-ins.

Skipped when Node.js is not installed. Run from the repo root:
python3 -m unittest discover -s tests -v
"""

import json
import os
import shutil
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
ACCESS_CHECK = REPO / "tools" / "contribute" / "cloudflare" / "check_access.mjs"
UP_CHECK = REPO / "tools" / "contribute" / "cloudflare" / "check_up.mjs"
KEY = "test-key-that-must-never-be-printed"


class StandIn:
    """A local server: answer(method, path, headers) returns (status, body) for each request."""

    def __init__(self, answer):
        self.calls = []
        stand_in = self

        class Handler(BaseHTTPRequestHandler):
            def respond(self):
                length = int(self.headers.get("Content-Length") or 0)
                self.rfile.read(length)
                stand_in.calls.append(self.path)
                status, body = answer(self.command, self.path, self.headers)
                data = json.dumps(body).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Content-Security-Policy", "script-src 'self'; frame-ancestors 'none'")
                self.send_header("X-Content-Type-Options", "nosniff")
                self.end_headers()
                self.wfile.write(data)

            do_GET = do_POST = do_PATCH = do_DELETE = respond

            def log_message(self, *args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d" % self.server.server_port
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.server.shutdown()
        self.server.server_close()


def closed_port_url():
    # A port nobody listens on behaves like a tool that is gone.
    server = ThreadingHTTPServer(("127.0.0.1", 0), BaseHTTPRequestHandler)
    url = "http://127.0.0.1:%d" % server.server_port
    server.server_close()
    return url


def run_check(script, *args, **env):
    full = {"PATH": os.environ["PATH"], "CHECK_WAIT_SECONDS": "0"}
    full.update(env)
    result = subprocess.run(["node", str(script), *args], capture_output=True, text=True, env=full, timeout=60)
    return result.returncode, result.stdout + result.stderr


def tool(state=None, health=(200, {"database": True, "mail": True})):
    """The tool as a visitor meets it; state replaces its answers to who is not signed in."""
    def answer(method, path, headers):
        if path == "/api/health":
            return health
        if path in ("/", "/config.js"):
            return 200, {}
        if path.startswith("/api/") and path.count("/") == 2 and path not in ("/api/", "/api/answers?", "/api/profiles", "/api/logins", "/api/sessions"):
            if method != "GET" and headers.get("Origin") == "https://example.com":
                return 403, {"error": "other_site"}
            if method == "GET" and path == "/api/answers":
                return 404, {"error": "no_such_address"}
            return state or (401, {"error": "signed_out"})
        return 404, {"error": "no_such_address"}
    return answer


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class AccessCheckTest(unittest.TestCase):
    def run_against(self, answer):
        server = StandIn(answer)
        self.addCleanup(server.close)
        code, out = run_check(ACCESS_CHECK, CONTRIBUTE_URL=server.url)
        return code, out, server

    def test_everything_refused_passes(self):
        code, out, server = self.run_against(tool())
        self.assertEqual(code, 0, out)
        self.assertRegex(out, r"All [3-9][0-9] checks passed")
        self.assertIn("/api/state", server.calls)
        self.assertIn("/api/decisions", server.calls)

    def test_an_address_that_answers_a_visitor_is_a_leak(self):
        for state in ((200, {"me": None}), (200, []), (400, {"error": "not_accepted"}), (401, {"error": "signed_out", "people": 3})):
            code, out, _ = self.run_against(tool(state))
            self.assertEqual(code, 1, out)
            self.assertIn("open where it must not be", out)

    def test_a_tool_that_does_not_answer_is_not_called_a_leak_or_a_pass(self):
        for state in ((503, {"error": "database"}), (429, {})):
            code, out, _ = self.run_against(tool(state))
            self.assertEqual(code, 2, out)
            self.assertIn("not a sign of a leak", out)
            self.assertNotIn("checks passed", out)
        code, out = run_check(ACCESS_CHECK, CONTRIBUTE_URL=closed_port_url())
        self.assertEqual(code, 2, out)

    def test_another_website_does_not_look_like_a_pass(self):
        code, out, _ = self.run_against(lambda method, path, headers: (404, {}))
        self.assertEqual(code, 1, out)


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class UpCheckTest(unittest.TestCase):
    def run_against(self, answer, *args, **env):
        server = StandIn(answer)
        self.addCleanup(server.close)
        code, out = run_check(UP_CHECK, *args, CONTRIBUTE_URL=server.url, **env)
        return code, out, server

    def test_working(self):
        code, out, server = self.run_against(tool())
        self.assertEqual(code, 0, out)
        self.assertIn("The contribution tool works", out)
        self.assertEqual(server.calls, ["/config.js", "/api/health"])

    def test_it_gets_more_tries(self):
        seen = []

        def answer(method, path, headers):
            seen.append(path)
            return tool()(method, path, headers) if len(seen) > 3 else (503, {})

        code, out, _ = self.run_against(answer)
        self.assertEqual(code, 0, out)
        self.assertIn("try 3 of 5", out)

    def test_each_problem_is_named(self):
        for health, words in (((503, {"error": "database"}), "free limit for today may be used up"), ((429, {}), "free limit for today is used up"),
                              ((500, {}), "Nobody can use the tool"), ((200, {"database": True, "mail": False}), "nobody gets a sign-in code")):
            code, out, _ = self.run_against(tool(health=health))
            self.assertEqual(code, 1, out)
            self.assertIn(words, out)

    def test_the_sync_does_not_need_email(self):
        code, out, server = self.run_against(tool(health=(200, {"database": True, "mail": False})), "--database")
        self.assertEqual(code, 0, out)
        self.assertEqual(server.calls, ["/api/health"])

    def test_no_address_and_no_settings(self):
        code, out = run_check(UP_CHECK, CONTRIBUTE_URL=closed_port_url(), GITHUB_ACTIONS="true")
        self.assertEqual(code, 1, out)
        self.assertIn("::error::", out)
        self.assertEqual(run_check(UP_CHECK)[0], 0)
        self.assertEqual(run_check(UP_CHECK, CI="true")[0], 1)


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class DatabaseAlarmTest(unittest.TestCase):
    """.github/scripts/database-alarm.sh: one issue per outage, with a stand-in for gh."""

    GH = """#!/bin/sh
echo "$@" | head -1 >> "$GH_LOG"
case "$1 $2" in
  "issue list") cat "$GH_OPEN" ;;
  "issue create") echo 7 > "$GH_OPEN" ;;
  "issue close") : > "$GH_OPEN" ;;
esac
"""

    def test_one_issue_per_outage(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            (tmp / "gh").write_text(self.GH, encoding="utf-8")
            (tmp / "gh").chmod(0o755)
            (tmp / "open").write_text("", encoding="utf-8")
            up = StandIn(tool())
            self.addCleanup(up.close)

            def check(url):
                (tmp / "log").write_text("", encoding="utf-8")
                env = dict(os.environ, PATH="%s:%s" % (tmp, os.environ["PATH"]), GH_LOG=str(tmp / "log"), GH_OPEN=str(tmp / "open"),
                           CONTRIBUTE_URL=url, CHECK_WAIT_SECONDS="0", GITHUB_REPOSITORY="o/r", ALARM_ASSIGNEE="someone")
                result = subprocess.run(["bash", str(REPO / ".github" / "scripts" / "database-alarm.sh")], env=env, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                return [" ".join(l.split()[:2]) for l in (tmp / "log").read_text(encoding="utf-8").splitlines()]

            down = closed_port_url()
            self.assertEqual(check(up.url), ["issue list"])                                    # all is well: silence
            self.assertEqual(check(down), ["issue list", "label create", "issue create"])      # the outage begins
            self.assertEqual(check(down), ["issue list"])                                      # still down: no second alarm
            self.assertEqual(check(up.url), ["issue list", "issue close"])                     # back again
            self.assertEqual(check(up.url), ["issue list"])


@unittest.skipUnless(shutil.which("node"), "Node.js is not installed")
class PublishTest(unittest.TestCase):
    """.github/scripts/cloudflare-deploy.sh, with a stand-in for Cloudflare's tool."""

    NPX = """#!/bin/sh
shift 2
echo "$@" >> "$LOG"
case "$1 $2" in
  "d1 list") cat "$DATABASES" ;;
  "d1 create") echo '[{"name": "papiamento-old", "uuid": "x"}, {"name": "papiamento", "uuid": "12345678-1234-1234-1234-123456789abc"}]' > "$DATABASES" ;;
  "deploy --secrets-file") cp "$3" "$LOG.secrets"; cp wrangler.jsonc "$LOG.config" ;;
esac
"""

    def publish(self, databases, **env):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            for part in (".github/scripts/cloudflare-deploy.sh", "tools/contribute/cloudflare/wrangler.jsonc"):
                (tmp / part).parent.mkdir(parents=True, exist_ok=True)
                shutil.copy(str(REPO / part), str(tmp / part))
            (tmp / "npx").write_text(self.NPX, encoding="utf-8")
            (tmp / "npx").chmod(0o755)
            (tmp / "databases").write_text(json.dumps(databases), encoding="utf-8")
            (tmp / "log").write_text("", encoding="utf-8")
            full = {"PATH": "%s:%s" % (tmp, os.environ["PATH"]), "LOG": str(tmp / "log"), "DATABASES": str(tmp / "databases"), "CLOUDFLARE_ACCOUNT_ID": "acc",
                    "CLOUDFLARE_API_TOKEN": KEY, "BREVO_API_KEY": KEY + "\n", "MAIL_FROM": "tool@example.org"}
            full.update(env)
            result = subprocess.run(["bash", str(tmp / ".github/scripts/cloudflare-deploy.sh")], env=full, capture_output=True, text=True)
            self.assertNotIn(KEY, result.stdout + result.stderr)
            log = [" ".join(l.split()[:2]) for l in (tmp / "log").read_text(encoding="utf-8").splitlines()]
            self.assertNotIn(KEY, (tmp / "log").read_text(encoding="utf-8"))
            read = lambda name: (tmp / name).read_text(encoding="utf-8") if (tmp / name).exists() else ""
            return result.returncode, log, result.stdout, read("log.secrets"), read("log.config")

    THERE = [{"name": "papiamento", "uuid": "12345678-1234-1234-1234-123456789abc"}]

    def test_the_first_time_makes_the_database_and_stops(self):
        code, log, out, _, _ = self.publish([], FIRST_TIME="true")
        self.assertEqual((code, log), (0, ["d1 list", "d1 create", "d1 list", "d1 migrations"]), out)
        self.assertIn("move the old data", out)

    def test_a_missing_database_is_never_replaced_by_an_empty_one(self):
        code, log, out, _, _ = self.publish([{"name": "papiamento-old", "uuid": "x"}])
        self.assertEqual((code, log), (1, ["d1 list"]))
        self.assertIn("find out what happened", out)

    def test_after_that_the_database_goes_first_and_then_the_tool(self):
        code, log, out, secrets, config = self.publish(self.THERE)
        self.assertEqual((code, log), (0, ["d1 list", "d1 migrations", "deploy --secrets-file"]), out)
        self.assertEqual(json.loads(secrets), {"BREVO_API_KEY": KEY, "MAIL_FROM": "tool@example.org"})
        self.assertIn('"database_id": "12345678-1234-1234-1234-123456789abc"', config)

    def test_a_missing_secret_is_named(self):
        code, log, out, _, _ = self.publish(self.THERE, BREVO_API_KEY="")
        self.assertEqual((code, log), (1, []))
        self.assertIn("BREVO_API_KEY is missing", out)


if __name__ == "__main__":
    unittest.main()
