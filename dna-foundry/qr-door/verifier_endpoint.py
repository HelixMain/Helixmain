"""Local verifier for signed QR tokens.

It trusts public keys already in the store. It does not sign, and it does not
listen outside 127.0.0.1. The default is an unbound factory used by tests.
"""
from __future__ import annotations

import json
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from signed_qr import MemoryKeyStore, MemoryNonceStore, verify


class Verifier:
    def __init__(self, store: MemoryKeyStore, nonces: MemoryNonceStore | None = None, clock=None) -> None:
        self.store = store
        self.nonces = nonces or MemoryNonceStore()
        self.clock = clock or (lambda: int(time.time()))

    def check(self, token: dict) -> dict:
        ok, reason = verify(token, self.store, self.nonces, now=self.clock())
        return {"ok": ok, "reason": reason}


def serve(verifier: Verifier, host: str = "127.0.0.1", port: int = 0) -> ThreadingHTTPServer:
    if host != "127.0.0.1":
        raise ValueError("verifier listens on 127.0.0.1 only")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args) -> None:
            return

        def _send(self, status: int, payload: dict) -> None:
            raw = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self) -> None:
            if self.path != "/health":
                self._send(404, {"ok": False, "reason": "not_found"})
                return
            self._send(200, {"ok": True, "service": "qr-verifier", "binds": "127.0.0.1"})

        def do_POST(self) -> None:
            if self.path != "/v1/verify":
                self._send(404, {"ok": False, "reason": "not_found"})
                return
            length = int(self.headers.get("Content-Length") or "0")
            if length > 16384:
                self._send(413, {"ok": False, "reason": "body_cap"})
                return
            try:
                body = json.loads(self.rfile.read(length).decode("utf-8"))
            except json.JSONDecodeError:
                self._send(400, {"ok": False, "reason": "bad_json"})
                return
            token = body.get("token")
            if not isinstance(token, dict):
                self._send(400, {"ok": False, "reason": "bad_shape"})
                return
            self._send(200, verifier.check(token))

    return ThreadingHTTPServer((host, port), Handler)
