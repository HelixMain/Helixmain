# SessionContext contract tests: deny-by-default, fail-closed on tamper,
# one mem/card/<id> namespace, Rust Session shape for SparkGatekeeper /invoke.
from __future__ import annotations
import copy, json, sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
import pytest
sys.path.insert(0, str(Path(__file__).parent.parent))
from session_context import (SessionContextError, assert_session_current,
    build_session_context, memory_namespace_for, to_gatekeeper_session, verify_card)

ROOT = Path(__file__).resolve().parents[3]
FIX = ROOT / "spark-gatekeeper" / "tests" / "fixtures"
CARD = json.loads((FIX / "dna_c1640d90_v4.json").read_text())
SEED = json.loads((FIX / "policy_seed_v4.json").read_text())
ALLOWLIST = json.loads((FIX / "tool_allowlist_v4.json").read_text())
NOW = datetime(2026, 12, 13, tzinfo=timezone.utc)

def live_card():
    c = copy.deepcopy(CARD); c["status"] = "live"
    from canonical import acting_hash, canonical_hash
    # status is not an acting key, but it is in the canonical card hash
    c["hash"] = canonical_hash(c); c["acting_hash"] = acting_hash(c)
    return c

def test_verify_fixture_card():
    v = verify_card(CARD)
    assert v["card_hash_verified"] and v["acting_hash_verified"]
    assert v["card_id"] == "dna_c1640d90" and v["card_version"] == 4

def test_deny_by_default():
    ctx = build_session_context(CARD, now=NOW)
    assert ctx["grant"]["decision"] == "deny"
    assert ctx["grant"]["matched_rule"] == "session-default-deny"
    assert ctx["grant"]["scope"]["tools"] == []
    assert ctx["memory_namespace"] == "mem/card/dna_c1640d90"
    assert ctx["channels"] == ["messaging", "phone", "video", "transaction"]

def test_tampered_card_fails_closed():
    c = copy.deepcopy(CARD); c["identity"]["name"] = "Other Business"
    with pytest.raises(SessionContextError):
        build_session_context(c, now=NOW)

def test_stale_acting_hash_fails_closed():
    c = copy.deepcopy(CARD); c["acting_hash"] = "0" * 64
    with pytest.raises(SessionContextError):
        build_session_context(c, now=NOW)

def test_scoped_allow_only_for_allowlisted_tools_on_live_card():
    ctx = build_session_context(live_card(), requested_tools=("kb.search", "refunds", "nope"),
                                 tool_allowlist=ALLOWLIST, policy_seed=SEED, now=NOW)
    assert ctx["grant"]["decision"] == "allow"
    assert ctx["grant"]["scope"]["tools"] == ["kb.search", "refunds"]
    topics = {t["topic"]: t["decision"] for t in ctx["grant"]["scope"]["topics"]}
    assert topics["refunds"] == "approval_required"
    assert topics["allergens"] == "allow"

def test_draft_card_grants_nothing():
    ctx = build_session_context(CARD, requested_tools=("kb.search",),
                                 tool_allowlist=ALLOWLIST, policy_seed=SEED, now=NOW)
    assert ctx["grant"]["decision"] == "deny"

def test_sid_verified_claim_without_id_fails_closed():
    with pytest.raises(SessionContextError):
        build_session_context(CARD, sid_verified=True, now=NOW)

def test_gatekeeper_session_shape_and_currency():
    ctx = build_session_context(live_card(), sid_id="sid_example", sid_verified=True,
                                 now=NOW, session_id="sess_test123", birth_receipt_id="rcpt_1")
    sess = to_gatekeeper_session(ctx)
    assert sess == {"id": "sess_test123", "card_id": "dna_c1640d90", "card_version": 4,
                    "acting_hash": ctx["acting_hash"], "birth_receipt_id": "rcpt_1",
                    "created_at": ctx["issued_at"], "expires_at": ctx["expires_at"]}
    assert_session_current(ctx, live_card(), now=NOW + timedelta(minutes=1))
    with pytest.raises(SessionContextError):
        assert_session_current(ctx, live_card(), now=NOW + timedelta(hours=2))

def test_matches_contract_schema():
    import jsonschema
    schema = json.loads((ROOT / "agent-os/contracts/session-context.json").read_text())
    ctx = build_session_context(live_card(), sid_id="sid_example", sid_verified=True, now=NOW)
    jsonschema.validate(ctx, schema)

def test_namespace_rejects_path_tricks():
    with pytest.raises(SessionContextError):
        memory_namespace_for("../evil")


def test_malformed_sid_id_fails_closed():
    for bad in ["SID_Oracle-7", "oracle-7", "sid_", "sid_oracle_7", "x" * 97]:
        with pytest.raises(SessionContextError):
            build_session_context(CARD, sid_id=bad, sid_verified=True, now=NOW)
    # canonical SID-steward example passes format validation
    ctx = build_session_context(CARD, sid_id="sid_oracle-7", sid_verified=True, now=NOW)
    assert ctx["sid"] == {"id": "sid_oracle-7", "version": "sid/0.1", "verified": True}
