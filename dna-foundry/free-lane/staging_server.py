"""Staging caller with limits, readiness, and JSON logs.

Listens on 127.0.0.1 only. It does not replace port 8011 or port 8022.
"""
from __future__ import annotations

import json
import time
from datetime import datetime, timezone
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).with_name("staging") / "caller-site" / "qr"
SILERO = Path(__file__).with_name("models") / "silero_vad.onnx"
LANE = "http://127.0.0.1:8022"
MAX_PATH = 128
MAX_QUERY = 64
SOCKET_TIMEOUT_S = 5
LOG_PATH = Path("/tmp/staging-caller.jsonl")

SECURITY_HEADERS = {
    "Content-Security-Policy": (
        "default-src 'none'; script-src 'self'; style-src 'self'; "
        "img-src 'self'; connect-src 'self'; base-uri 'none'; "
        "frame-ancestors 'none'; form-action 'none'"
    ),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cache-Control": "no-store",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
}


def _files_ok(root: Path = ROOT, silero: Path = SILERO) -> dict:
    page = (root / "free-lane.html").is_file()
    webrtc = (root / "free-lane-rtc.js").is_file()
    boot = (root / "free-lane-boot.js").is_file()
    style = (root / "free-lane.css").is_file()
    model = silero.is_file()
    return {
        "page": page,
        "webrtc": webrtc,
        "boot": boot,
        "style": style,
        "silero_model": model,
        "ready": page and webrtc and boot and style and model,
    }


def health(root: Path = ROOT, silero: Path = SILERO) -> dict:
    files = _files_ok(root, silero)
    return {
        "status": "ok",
        "service": "staging-caller",
        "bind": "127.0.0.1",
        "language": "en-US",
        "lane": LANE,
        "timeout_s": SOCKET_TIMEOUT_S,
        "max_path": MAX_PATH,
        "max_query": MAX_QUERY,
        **{key: files[key] for key in ("page", "webrtc", "silero_model")},
        "silero_bytes": silero.stat().st_size if silero.is_file() else 0,
    }


def readiness(root: Path = ROOT, silero: Path = SILERO) -> tuple[int, dict]:
    files = _files_ok(root, silero)
    status = 200 if files["ready"] else 503
    return status, {"status": "ready" if files["ready"] else "not_ready", **files}


def log_event(record: dict, path: Path = LOG_PATH) -> None:
    safe = {key: value for key, value in record.items() if key != "query"}
    safe["ts"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(safe, separators=(",", ":")) + "\n")


def request_target(raw: str) -> tuple[int, str]:
    """Return an HTTP status and a safe path. 0 means the path may be served."""
    if len(raw) > MAX_PATH + MAX_QUERY + 1:
        return 414, "/"
    path, _, query = raw.partition("?")
    if len(path) > MAX_PATH or len(query) > MAX_QUERY:
        return 414, "/"
    decoded = unquote(path)
    if decoded != path or "\\" in path or ".." in path.split("/"):
        return 400, "/"
    return 0, path


class StagingHandler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    log_path = LOG_PATH

    def handle(self) -> None:
        self.connection.settimeout(SOCKET_TIMEOUT_S)
        super().handle()

    def log_message(self, fmt: str, *args) -> None:
        return

    def _send_json(self, status: int, payload: dict) -> None:
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self._headers(len(raw), "application/json")
        self.end_headers()
        self.wfile.write(raw)

    def _headers(self, length: int, content_type: str) -> None:
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(length))
        for name, value in SECURITY_HEADERS.items():
            self.send_header(name, value)

    def _reject(self, status: int) -> None:
        self._send_json(status, {"ok": False, "error": "rejected"})
        log_event({"method": self.command, "path": "/", "status": status, "bytes": 0, "ms": 0}, self.log_path)

    def do_POST(self) -> None:
        self._reject(405)

    def do_PUT(self) -> None:
        self._reject(405)

    def do_GET(self) -> None:
        started = time.perf_counter()
        status_limit, path = request_target(self.path)
        if status_limit:
            self._reject(status_limit)
            return
        if path == "/health":
            self._send_json(200, health())
            self._logged("GET", path, 200, started)
            return
        if path == "/ready":
            code, body = readiness()
            self._send_json(code, body)
            self._logged("GET", path, code, started)
            return
        if path == "/":
            self.path = "/free-lane.html"
        super().do_GET()
        self._logged("GET", path, getattr(self, "_last_status", 200), started)

    def send_response(self, code: int, message: str | None = None) -> None:
        self._last_status = code
        super().send_response(code, message)

    def end_headers(self) -> None:
        if getattr(self, "_security_sent", False) is not True and self.path.split("?", 1)[0] not in ("/health", "/ready"):
            for name, value in SECURITY_HEADERS.items():
                self.send_header(name, value)
            self._security_sent = True
        super().end_headers()

    def _logged(self, method: str, path: str, status: int, started: float) -> None:
        log_event({
            "method": method,
            "path": path,
            "status": status,
            "ms": round((time.perf_counter() - started) * 1000, 1),
        }, self.log_path)


def serve(host: str = "127.0.0.1", port: int = 8030, log_path: Path = LOG_PATH) -> ThreadingHTTPServer:
    if host != "127.0.0.1":
        raise ValueError("staging caller listens on 127.0.0.1 only")
    handler = partial(StagingHandler, directory=str(ROOT))
    handler.log_path = log_path
    # partial() objects do not keep subclass attrs the handler instance reads
    # from the class. Bind the log path on the class for this process.
    StagingHandler.log_path = log_path
    server = ThreadingHTTPServer((host, port), handler)
    server.timeout = SOCKET_TIMEOUT_S
    return server
