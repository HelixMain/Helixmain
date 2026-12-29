"""KMS adapter and verifier endpoint. Ephemeral keys only. No network signer."""
from __future__ import annotations

import json
import threading
import unittest
import urllib.request

from kms_signer import AwsKmsSigner, KmsSignRequest, MemorySigner, SignerUnavailable, build_token
from signed_qr import MemoryKeyStore
from verifier_endpoint import Verifier, serve


class RecordingTransport:
    def __init__(self, signer: MemorySigner) -> None:
        self.signer = signer
        self.requests: list[KmsSignRequest] = []

    def sign(self, request: KmsSignRequest) -> bytes:
        self.requests.append(request)
        return self.signer.sign(request.message)


class KmsTests(unittest.TestCase):
    def test_default_kms_signer_refuses_and_does_not_sign(self) -> None:
        signer = AwsKmsSigner("door-key-1", "ab" * 32, endpoint="https://kms.example.invalid")
        with self.assertRaises(SignerUnavailable):
            signer.sign(b"payload")

    def test_injected_transport_signs_without_choosing_a_host_call(self) -> None:
        memory = MemorySigner("door-key-1")
        transport = RecordingTransport(memory)
        signer = AwsKmsSigner(
            memory.key_id,
            memory.public_key_hex(),
            transport=transport,
            endpoint="https://kms.example.invalid",
        )
        token = build_token(
            signer,
            door_id="door-demo",
            card_id="card-demo",
            now=1_700_000_000,
            ttl=60,
            nonce="ab" * 16,
        )
        self.assertEqual(len(transport.requests), 1)
        request = transport.requests[0]
        self.assertEqual(request.signing_algorithm, "ED25519_SHA_512")
        self.assertEqual(request.message_type, "RAW")
        self.assertEqual(request.endpoint, "https://kms.example.invalid")
        self.assertEqual(token["signature"]["alg"], "ed25519")
        self.assertEqual(len(token["signature"]["value"]), 128)


class VerifierTests(unittest.TestCase):
    def test_endpoint_accepts_once_and_rejects_reuse(self) -> None:
        memory = MemorySigner("door-key-1")
        store = MemoryKeyStore()
        store.register_public(memory.key_id, memory.public_key_hex(), not_before=1_700_000_000)
        now = {"value": 1_700_000_030}
        verifier = Verifier(store, clock=lambda: now["value"])
        token = build_token(
            memory,
            door_id="door-demo",
            card_id="card-demo",
            now=1_700_000_000,
            ttl=60,
            nonce="cd" * 16,
        )
        server = serve(verifier)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            self.assertEqual(server.server_address[0], "127.0.0.1")

            def post(body: dict) -> dict:
                request = urllib.request.Request(
                    f"http://127.0.0.1:{port}/v1/verify",
                    data=json.dumps(body).encode("utf-8"),
                    headers={"Content-Type": "application/json"},
                )
                with urllib.request.urlopen(request, timeout=5) as response:
                    return json.loads(response.read().decode("utf-8"))

            with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5) as health:
                self.assertEqual(health.status, 200)
            self.assertEqual(post({"token": token}), {"ok": True, "reason": "ok"})
            self.assertEqual(post({"token": token}), {"ok": False, "reason": "nonce_reused"})
            now["value"] = 1_700_000_100
            later = build_token(
                memory,
                door_id="door-demo",
                card_id="card-demo",
                now=1_700_000_000,
                ttl=60,
                nonce="ef" * 16,
            )
            self.assertEqual(post({"token": later}), {"ok": False, "reason": "expired"})
        finally:
            server.shutdown()


if __name__ == "__main__":
    unittest.main()
