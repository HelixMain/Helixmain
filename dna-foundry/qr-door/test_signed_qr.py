"""Ephemeral-key tests for the signed QR door prototype. Prints no key bytes."""
import unittest

from signed_qr import (
    MemoryKeyStore,
    MemoryNonceStore,
    canonical_json,
    issue,
    verify,
)


def store_at(now=1_000):
    store = MemoryKeyStore()
    store.generate("door-key-a", not_before=now)
    return store


def token(store, now=1_000, nonce="ab" * 16, ttl=60, **kwargs):
    return issue(
        store,
        door_id="front",
        card_id="nostlink",
        now=now,
        ttl=ttl,
        nonce=nonce,
        **kwargs,
    )


class SignedQrTest(unittest.TestCase):
    def test_canonical_order_is_stable_and_keeps_null(self):
        left = canonical_json({"b": 1, "a": None})
        right = canonical_json({"a": None, "b": 1})
        self.assertEqual(left, right)
        self.assertEqual(left, '{"a":null,"b":1}')

    def test_issue_and_verify_once(self):
        store = store_at()
        nonces = MemoryNonceStore()
        made = token(store)
        self.assertNotIn("_private", str(made))
        ok, reason = verify(made, store, nonces, now=1_010)
        self.assertEqual((ok, reason), (True, "ok"))
        ok, reason = verify(made, store, nonces, now=1_010)
        self.assertEqual((ok, reason), (False, "nonce_reused"))

    def test_expired_and_tampered_payload_fail(self):
        store = store_at()
        made = token(store, ttl=30)
        ok, reason = verify(made, store, MemoryNonceStore(), now=1_030)
        self.assertEqual((ok, reason), (False, "expired"))
        made["payload"]["door_id"] = "side"
        ok, reason = verify(made, store, MemoryNonceStore(), now=1_010)
        self.assertEqual((ok, reason), (False, "signature_invalid"))

    def test_revoked_key_fails_and_cannot_sign(self):
        store = store_at()
        made = token(store)
        store.revoke("door-key-a")
        ok, reason = verify(made, store, MemoryNonceStore(), now=1_010)
        self.assertEqual((ok, reason), (False, "key_revoked"))
        with self.assertRaises(RuntimeError):
            token(store, nonce="cd" * 16)

    def test_retired_key_verifies_old_token_only(self):
        store = store_at()
        old = token(store, nonce="11" * 16)
        store.retire("door-key-a", at=1_050)
        store.generate("door-key-b", not_before=1_050)
        ok, reason = verify(old, store, MemoryNonceStore(), now=1_040)
        self.assertEqual((ok, reason), (True, "ok"))
        fresh = token(store, now=1_050, nonce="22" * 16)
        self.assertEqual(fresh["payload"]["key_id"], "door-key-b")
        ok, reason = verify(fresh, store, MemoryNonceStore(), now=1_060)
        self.assertEqual((ok, reason), (True, "ok"))

    def test_swapped_public_key_is_refused(self):
        store = store_at()
        made = token(store)
        made["signature"]["public_key"] = "00" * 32
        ok, reason = verify(made, store, MemoryNonceStore(), now=1_010)
        self.assertEqual((ok, reason), (False, "public_key_mismatch"))

    def test_ttl_over_five_minutes_is_refused(self):
        store = store_at()
        with self.assertRaises(ValueError):
            token(store, ttl=301)


if __name__ == "__main__":
    unittest.main()
