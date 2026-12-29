"""Signed QR evaluations: tamper, expiry, replay, and a fixed fuzz set.

Keys are created in memory for the run and are not printed.
"""
from __future__ import annotations

import random

from signed_qr import MemoryKeyStore, MemoryNonceStore, issue, verify

NOW = 1_700_000_000
NONCE = "ab" * 16


def _issue(store: MemoryKeyStore, nonce: str = NONCE, ttl: int = 60, now: int = NOW) -> dict:
    return issue(
        store,
        door_id="door-eval",
        card_id="card-eval",
        now=now,
        ttl=ttl,
        nonce=nonce,
        account_id=None,
        region=None,
    )


def _check(store, nonces, token, now=NOW):
    return verify(token, store, nonces, now=now)


def run_evals() -> list[dict]:
    store = MemoryKeyStore()
    store.generate("eval-key", not_before=NOW - 120)
    rows: list[dict] = []

    def add(name: str, group: str, ok: bool, reason: str, expect: str) -> None:
        rows.append({
            "name": name,
            "group": group,
            "ok": ok,
            "reason": reason,
            "expect": expect,
            "passed": (reason == expect) and (ok is (expect == "ok")),
        })

    token = _issue(store)
    nonces = MemoryNonceStore()
    ok, reason = _check(store, nonces, token)
    add("fresh", "replay", ok, reason, "ok")
    ok, reason = _check(store, nonces, token)
    add("replay", "replay", ok, reason, "nonce_reused")

    tampered = _issue(store, nonce="cd" * 16)
    payload = dict(tampered["payload"])
    payload["door_id"] = "door-other"
    tampered = {**tampered, "payload": payload}
    ok, reason = _check(store, MemoryNonceStore(), tampered)
    add("payload-field", "tamper", ok, reason, "signature_invalid")

    flipped = _issue(store, nonce="ef" * 16)
    raw = flipped["signature"]["value"]
    flipped["signature"] = {**flipped["signature"], "value": ("0" if raw[0] != "0" else "1") + raw[1:]}
    ok, reason = _check(store, MemoryNonceStore(), flipped)
    add("signature-byte", "tamper", ok, reason, "signature_invalid")

    swapped = _issue(store, nonce="12" * 16)
    swapped["signature"] = {**swapped["signature"], "public_key": "ab" * 32}
    ok, reason = _check(store, MemoryNonceStore(), swapped)
    add("public-key-swap", "tamper", ok, reason, "public_key_mismatch")

    expired = _issue(store, nonce="34" * 16, ttl=30, now=NOW - 40)
    ok, reason = _check(store, MemoryNonceStore(), expired, now=NOW)
    add("past-exp", "expiry", ok, reason, "expired")

    early = _issue(store, nonce="56" * 16, ttl=60, now=NOW + 30)
    ok, reason = _check(store, MemoryNonceStore(), early, now=NOW)
    add("before-iat", "expiry", ok, reason, "not_yet_valid")

    rng = random.Random(32)
    fuzz_nonces = set()
    for index in range(24):
        kind = index % 6
        nonce = f"{index:032x}"
        if kind == 0:
            token = _issue(store, nonce=nonce)
            token["payload"] = {**token["payload"], "iat": 1.5}
            expect = "bad_shape"
        elif kind == 1:
            token = _issue(store, nonce=nonce)
            token["payload"] = {**token["payload"], "extra": "no"}
            expect = "bad_shape"
        elif kind == 2:
            token = {"format": "helix-qr-door/0.1-prototype", "payload": {}, "signature": {}}
            expect = "bad_shape"
        elif kind == 3:
            token = _issue(store, nonce=nonce)
            token["signature"] = {**token["signature"], "alg": rng.choice(["none", "rs256", ""])}
            expect = "bad_shape"
        elif kind == 4:
            token = _issue(store, nonce=nonce)
            token["signature"] = {**token["signature"], "value": "zz"}
            expect = "bad_shape"
        else:
            token = _issue(store, nonce=nonce)
            token["payload"] = {**token["payload"], "nonce": "NOPE"}
            expect = "bad_shape"
        ok, reason = _check(store, MemoryNonceStore(), token)
        add(f"fuzz-{index}", "fuzz", ok, reason, expect)
        fuzz_nonces.add(nonce)
    if len(fuzz_nonces) != 24:
        add("fuzz-nonce-spread", "fuzz", False, "collision", "unique")

    edge = MemoryKeyStore()
    edge.generate("edge-key", not_before=NOW - 120)
    long_lived = _issue(edge, nonce="78" * 16, ttl=300, now=NOW)
    ok, reason = _check(edge, MemoryNonceStore(), long_lived, now=NOW + 299)
    add("ttl-300-still-valid", "expiry", ok, reason, "ok")
    ok, reason = _check(edge, MemoryNonceStore(), long_lived, now=NOW + 300)
    add("ttl-300-at-exp", "expiry", ok, reason, "expired")
    try:
        _issue(edge, nonce="9a" * 16, ttl=301, now=NOW)
        add("ttl-301", "expiry", True, "issued", "refused")
    except ValueError:
        add("ttl-301", "expiry", False, "refused", "refused")

    upper = _issue(edge, nonce="bc" * 16)
    upper["payload"] = {**upper["payload"], "nonce": "AB" * 16}
    ok, reason = _check(edge, MemoryNonceStore(), upper)
    add("nonce-uppercase", "fuzz", ok, reason, "bad_shape")

    empty_ok, empty_reason = verify({}, edge, MemoryNonceStore(), now=NOW)
    add("empty-token", "fuzz", empty_ok, empty_reason, "bad_shape")

    first = _issue(edge, nonce="de" * 16)
    second = _issue(edge, nonce="f0" * 16)
    box = MemoryNonceStore()
    ok, reason = _check(edge, box, first)
    add("distinct-a", "replay", ok, reason, "ok")
    ok, reason = _check(edge, box, second)
    add("distinct-b", "replay", ok, reason, "ok")

    retire_store = MemoryKeyStore()
    retire_store.generate("retire-key", not_before=NOW - 120)
    old = issue(retire_store, door_id="door-eval", card_id="card-eval", now=NOW, ttl=60, nonce="11" * 16)
    retire_store.retire("retire-key", at=NOW + 10)
    ok, reason = verify(old, retire_store, MemoryNonceStore(), now=NOW + 20)
    add("retired-old-token", "tamper", ok, reason, "ok")
    late = dict(old)
    late_payload = dict(old["payload"])
    late_payload["iat"] = NOW + 10
    late_payload["exp"] = NOW + 40
    late_payload["nonce"] = "22" * 16
    late["payload"] = late_payload
    ok, reason = verify(late, retire_store, MemoryNonceStore(), now=NOW + 20)
    add("retired-late-iat", "tamper", ok, reason, "key_retired")

    revoke_store = MemoryKeyStore()
    revoke_store.generate("revoke-key", not_before=NOW - 120)
    doomed = issue(revoke_store, door_id="door-eval", card_id="card-eval", now=NOW, ttl=60, nonce="33" * 16)
    revoke_store.revoke("revoke-key")
    ok, reason = verify(doomed, revoke_store, MemoryNonceStore(), now=NOW + 1)
    add("revoked", "tamper", ok, reason, "key_revoked")
    return rows
