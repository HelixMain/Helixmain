"""The canonical agent-identity-binding record: schema, signatures, and the three
carriers it is meant to replace.

Two halves, both needed:
  1. shape — jsonschema against agent-os/contracts/agent-identity-binding.json for
     a real example per door (browser / mesh / telephone), plus the negatives that
     keep the shape tight (missing field, extra field, prefixed acting_hash,
     wrong door, colon-form sid).
  2. bytes — the signature must verify over the documented canonical body, and a
     one-character change anywhere in the signed fields must break it. A shape
     without this half is a style guide, not a contract.

The fixtures carry a public key derived from a published seed (see
docs/agent-identity-binding.md); no secret is in the repository.
"""
from __future__ import annotations

import copy
import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCHEMA = ROOT / "agent-os" / "contracts" / "agent-identity-binding.json"
FIXTURES = ROOT / "infra" / "fixtures" / "identity-bindings"
RECORD = "helix.agent-identity-binding/1"

try:
    import jsonschema  # type: ignore

    HAVE_JSONSCHEMA = True
except Exception:  # pragma: no cover - environment dependent
    HAVE_JSONSCHEMA = False

try:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey  # type: ignore
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat  # type: ignore

    HAVE_CRYPTO = True
except Exception:  # pragma: no cover - environment dependent
    HAVE_CRYPTO = False


def load(name: str) -> dict:
    return json.loads((FIXTURES / name).read_text())


def schema() -> dict:
    return json.loads(SCHEMA.read_text())


def canonical_body(record: dict) -> bytes:
    """The exact bytes a signature covers.

    Everything except `signature` (it is the output) and `carrier` (informational,
    excluded so a door can move its carrier without invalidating live bindings).
    Keys sorted at every level, no insignificant whitespace, UTF-8.
    """
    body = {k: v for k, v in record.items() if k not in ("signature", "carrier")}
    return json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def verify(record: dict) -> bool:
    raw = bytes.fromhex(record["signer_pubkey"]["value"])
    key = Ed25519PublicKey.from_public_bytes(raw)
    try:
        key.verify(bytes.fromhex(record["signature"]), canonical_body(record))
        return True
    except Exception:
        return False


class SchemaShapeTests(unittest.TestCase):
    def test_schema_itself_is_valid_draft_2020_12(self):
        if not HAVE_JSONSCHEMA:
            self.skipTest("jsonschema not installed (run in .venv-contracts)")
        jsonschema.Draft202012Validator.check_schema(schema())

    def test_every_door_has_a_valid_example(self):
        if not HAVE_JSONSCHEMA:
            self.skipTest("jsonschema not installed (run in .venv-contracts)")
        validator = jsonschema.Draft202012Validator(schema())
        for name in ("browser.json", "mesh.json", "telephone.json"):
            rec = load(name)
            errors = sorted(validator.iter_errors(rec), key=str)
            self.assertEqual(errors, [], f"{name}: {[e.message for e in errors]}")
            self.assertEqual(rec["schema"], RECORD)

    def test_one_example_per_door_and_they_agree_on_the_triple(self):
        records = [load(n) for n in ("browser.json", "mesh.json", "telephone.json")]
        self.assertEqual({r["door"] for r in records}, {"browser", "mesh", "telephone"})
        # The whole point: the same triple, three carriers.
        triples = {(r["sid_id"], r["card_id"], r["acting_hash"]) for r in records}
        self.assertEqual(len(triples), 1)

    def test_missing_required_field_is_refused(self):
        if not HAVE_JSONSCHEMA:
            self.skipTest("jsonschema not installed")
        rec = load("mesh.json")
        for field in ("sid_id", "card_id", "acting_hash", "pubkey", "door", "issued_at", "signer_pubkey", "signature"):
            bad = copy.deepcopy(rec)
            bad.pop(field)
            with self.assertRaises(jsonschema.ValidationError, msg=field):
                jsonschema.validate(bad, schema())

    def test_unknown_field_is_refused_not_dropped(self):
        if not HAVE_JSONSCHEMA:
            self.skipTest("jsonschema not installed")
        bad = load("mesh.json")
        bad["extra"] = "a door inventing its own field"
        with self.assertRaises(jsonschema.ValidationError):
            jsonschema.validate(bad, schema())

    def test_acting_hash_must_be_bare_hex(self):
        """The CARD.md frontmatter writes `sha256:<hex>`. A binding that copies it
        verbatim would look right and compare unequal to every other door."""
        if not HAVE_JSONSCHEMA:
            self.skipTest("jsonschema not installed")
        bad = load("telephone.json")
        bad["acting_hash"] = "sha256:" + bad["acting_hash"]
        with self.assertRaises(jsonschema.ValidationError):
            jsonschema.validate(bad, schema())

    def test_sid_must_be_underscore_form(self):
        if not HAVE_JSONSCHEMA:
            self.skipTest("jsonschema not installed")
        bad = load("telephone.json")
        bad["sid_id"] = "sid:eco-voice-reception"  # what the telephony fixture carries today
        with self.assertRaises(jsonschema.ValidationError):
            jsonschema.validate(bad, schema())

    def test_signer_pubkey_is_a_key_object_not_a_bare_hex(self):
        """One shape for every key in the record: a reader must never have to
        special-case the signer. agent-phone already enforces this (diff D8)."""
        if not HAVE_JSONSCHEMA:
            self.skipTest("jsonschema not installed")
        bad = load("mesh.json")
        bad["signer_pubkey"] = bad["signer_pubkey"]["value"]
        with self.assertRaises(jsonschema.ValidationError):
            jsonschema.validate(bad, schema())

    def test_card_hash_is_optional_but_must_be_bare_hex(self):
        if not HAVE_JSONSCHEMA:
            self.skipTest("jsonschema not installed")
        rec = load("mesh.json")
        rec.pop("card_hash")
        jsonschema.validate(rec, schema())
        bad = load("mesh.json")
        bad["card_hash"] = "sha256:" + bad["card_hash"]
        with self.assertRaises(jsonschema.ValidationError):
            jsonschema.validate(bad, schema())

    def test_door_is_a_closed_set(self):
        if not HAVE_JSONSCHEMA:
            self.skipTest("jsonschema not installed")
        bad = load("browser.json")
        bad["door"] = "gateway"
        with self.assertRaises(jsonschema.ValidationError):
            jsonschema.validate(bad, schema())

    def test_nostr_pubkey_must_declare_its_algorithm(self):
        """An npub is secp256k1-xonly + bech32; labelling it ed25519 would make a
        verifier try the wrong curve and 'prove' the binding is invalid."""
        if not HAVE_JSONSCHEMA:
            self.skipTest("jsonschema not installed")
        bad = load("browser.json")
        bad["pubkey"] = {"alg": "ed25519", "encoding": "bech32", "value": "npub1x"}
        with self.assertRaises(jsonschema.ValidationError):
            jsonschema.validate(bad, schema())


class SignatureBytesTests(unittest.TestCase):
    def test_canonical_body_is_key_order_independent(self):
        rec = load("mesh.json")
        shuffled = {k: rec[k] for k in reversed(list(rec.keys()))}
        self.assertEqual(canonical_body(rec), canonical_body(shuffled))

    def test_canonical_body_excludes_signature_and_carrier(self):
        rec = load("mesh.json")
        body = canonical_body(rec).decode()
        self.assertNotIn("signature", body)
        self.assertNotIn("carrier", body)

    def test_every_door_signature_verifies(self):
        if not HAVE_CRYPTO:
            self.skipTest("cryptography not installed (run in .venv-contracts)")
        for name in ("browser.json", "mesh.json", "telephone.json"):
            self.assertTrue(verify(load(name)), f"{name} does not verify")

    def test_tampering_any_signed_field_breaks_the_signature(self):
        if not HAVE_CRYPTO:
            self.skipTest("cryptography not installed")
        for field, value in (
            ("sid_id", "sid_other_agent"),
            ("card_id", "dna_other_card"),
            ("acting_hash", "0" * 64),
            ("door", "mesh"),
            ("issued_at", "2026-12-15T09:00:01Z"),
        ):
            bad = load("browser.json")
            if bad.get(field) == value:
                continue
            bad[field] = value
            self.assertFalse(verify(bad), f"tampering {field} must fail verification")

    def test_carrier_may_change_without_breaking_the_signature(self):
        """Carriers are a transport detail; moving a binding from a registry file to
        a genesis record must not require re-signing an identity."""
        if not HAVE_CRYPTO:
            self.skipTest("cryptography not installed")
        rec = load("telephone.json")
        rec["carrier"] = {"kind": "card-genesis", "ref": "moved for the test"}
        self.assertTrue(verify(rec))

    def test_a_different_signer_does_not_verify(self):
        """A binding signed by someone else's key must fail, even with a valid
        signature shape: signer_pubkey is pinned, not discovered."""
        if not HAVE_CRYPTO:
            self.skipTest("cryptography not installed")
        rec = load("mesh.json")
        rec["signer_pubkey"] = {"alg": "ed25519", "encoding": "hex", "value": "00" * 32}
        self.assertFalse(verify(rec))


if __name__ == "__main__":
    unittest.main()
