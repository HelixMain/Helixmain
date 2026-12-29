"""Staging caller limits, headers, readiness, and a 20-call smoke."""
import json
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

from staging_server import LOG_PATH, SECURITY_HEADERS, health, readiness, request_target, serve


class StagingServerTests(unittest.TestCase):
    def test_limits_and_readiness(self) -> None:
        self.assertEqual(request_target("/free-lane.html"), (0, "/free-lane.html"))
        self.assertEqual(request_target("/../secret")[0], 400)
        self.assertEqual(request_target("/" + ("a" * 200))[0], 414)
        self.assertEqual(request_target("/ok?" + ("b" * 80))[0], 414)
        code, body = readiness()
        self.assertEqual(code, 200)
        self.assertEqual(body["status"], "ready")
        self.assertEqual(health()["language"], "en-US")

    def test_page_headers_and_smoke(self) -> None:
        log_path = Path("/tmp/staging-caller-test.jsonl")
        if log_path.exists():
            log_path.unlink()
        server = serve("127.0.0.1", 0, log_path)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        base = f"http://127.0.0.1:{port}"
        try:
            for _ in range(20):
                with urllib.request.urlopen(base + "/health", timeout=5) as response:
                    self.assertEqual(response.status, 200)
                    self.assertEqual(response.headers["X-Content-Type-Options"], "nosniff")
                    self.assertIn("default-src 'none'", response.headers["Content-Security-Policy"])
            with urllib.request.urlopen(base + "/ready", timeout=5) as ready:
                self.assertEqual(ready.status, 200)
                self.assertEqual(json.loads(ready.read())["status"], "ready")
            with urllib.request.urlopen(base + "/free-lane.html", timeout=5) as page:
                html = page.read().decode("utf-8")
                self.assertEqual(page.headers["Content-Security-Policy"], SECURITY_HEADERS["Content-Security-Policy"])
                self.assertNotIn("<script>", html.lower().replace(" ", ""))
            self.assertIn("free-lane-boot.js", html)
            self.assertIn("Nothing is dialed", html)
            request = urllib.request.Request(base + "/free-lane.html", method="POST", data=b"{}")
            with self.assertRaises(urllib.error.HTTPError) as caught:
                urllib.request.urlopen(request, timeout=5)
            self.assertEqual(caught.exception.code, 405)
            with self.assertRaises(urllib.error.HTTPError) as huge:
                urllib.request.urlopen(base + "/" + ("n" * 200), timeout=5)
            self.assertEqual(huge.exception.code, 414)
        finally:
            server.shutdown()
        lines = [json.loads(line) for line in log_path.read_text(encoding="utf-8").splitlines() if line]
        self.assertGreaterEqual(len(lines), 20)
        self.assertNotIn("query", lines[0])
        self.assertIn("ms", lines[0])


if __name__ == "__main__":
    unittest.main()
