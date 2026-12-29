"""Policy tests plus one synthetic latency proof. No paid provider."""
from __future__ import annotations

import json
import threading
import unittest
import urllib.request
from pathlib import Path

import free_lane

FIXTURE = Path(__file__).with_name("fixtures") / "slice-card.json"
PROOF_DIR = Path(__file__).with_name("proof")


class PolicyTests(unittest.TestCase):
    def test_language_and_caps_are_fixed(self) -> None:
        found = free_lane.caps()
        self.assertEqual(found["language"], "en-US")
        self.assertEqual(found["stt"], "en")
        self.assertEqual(found["tts"], "en_US-lessac-medium")
        self.assertEqual(found["model"], "qwen3:0.6b")
        self.assertEqual(found["provider_spend_usd"], 0)
        self.assertEqual(found["paid_providers"], [])
        self.assertEqual(found["ollama"], "http://127.0.0.1:11434")

    def test_price_and_language_do_not_call_the_model(self) -> None:
        cache = free_lane.CardSliceCache()
        price = free_lane.turn("What is the nightly price?", FIXTURE, cache)
        other = free_lane.turn("Réponds en français", FIXTURE, cache)
        self.assertEqual(price["tool"], "hold")
        self.assertEqual(price["model_calls"], 0)
        self.assertEqual(price["language"], "en-US")
        self.assertEqual(other["kind"], "language")
        self.assertEqual(other["model_calls"], 0)
        self.assertTrue(price["slice"]["contact_withheld"])
        self.assertNotIn("contact", price["slice"])
        self.assertIs(price["slice"]["email_present"], False)

    def test_card_slice_hash_repeats_and_keeps_null(self) -> None:
        cache = free_lane.CardSliceCache()
        first = cache.load(FIXTURE)
        second = cache.get(FIXTURE)
        self.assertEqual(first["record_hash"], second["record_hash"])
        self.assertEqual(second["cache"], "hit")
        card = json.loads(FIXTURE.read_text(encoding="utf-8"))
        self.assertIsNone(card["prospect_card"]["identity"]["legal_business_name"])
        self.assertIsNone(card["prospect_card"]["identity"]["contact"]["phone"])
        self.assertIn("pricing", second["slice"]["null_fields"])
        self.assertEqual(len(second["record_hash"]), 64)

    def test_local_turn_endpoint(self) -> None:
        server = free_lane.serve("127.0.0.1", 0, FIXTURE)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            port = server.server_address[1]
            health = urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5)
            self.assertEqual(health.status, 200)
            body = json.dumps({"text": "Tell me the website"}).encode("utf-8")
            request = urllib.request.Request(
                f"http://127.0.0.1:{port}/v1/turn",
                data=body,
                headers={"Content-Type": "application/json"},
            )
            with urllib.request.urlopen(request, timeout=5) as response:
                payload = json.loads(response.read().decode("utf-8"))
            self.assertEqual(payload["tool"], "card_slice")
            self.assertEqual(payload["model_calls"], 0)
            self.assertEqual(payload["language"], "en-US")
            self.assertIn("example.invalid", payload["spoken"])
        finally:
            server.shutdown()


class SyntheticProof(unittest.TestCase):
    def test_local_stack_latency(self) -> None:
        PROOF_DIR.mkdir(exist_ok=True)
        proof = free_lane.run_synthetic_proof(PROOF_DIR, FIXTURE)
        (PROOF_DIR / "latency.json").write_text(
            json.dumps(proof, indent=2) + "\n", encoding="utf-8"
        )
        self.assertEqual(proof["language"], "en-US")
        self.assertTrue(proof["hash_repeat"])
        self.assertEqual(proof["cache_second"], "hit")
        self.assertGreater(proof["tts_ms"], 0)
        self.assertGreater(proof["stt_ms"], 0)
        self.assertGreater(proof["llm_ms"], 0)
        self.assertLessEqual(proof["tts_seconds"], free_lane.MAX_AUDIO_SECONDS)
        self.assertEqual(proof["provider_spend_usd"], 0)
        self.assertIn("ready", proof["stt_text"].lower())
        self.assertIn("ready", proof["llm_text"].lower())


if __name__ == "__main__":
    unittest.main()
