"""OMO telephony port against Agent-phone's real InboundRouter.

Uses the sibling agent-phone checkout (read-only) so the router, its DID gate
and its SID/CARD binding are the real ones. Skips when that checkout or its
`minipae` dependency is absent, so OMO's own suite stays self-contained.
"""
from __future__ import annotations

import importlib.util
import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = ROOT / "infra" / "fixtures" / "telephony"
DID_MAP = FIXTURES / "did_routes.json"
SID_CARDS = FIXTURES / "sid_cards" / "eco.json"

MAPPED_DID = "+15550100100"
UNMAPPED_DID = "+15550109999"


def _sibling(name: str) -> Path | None:
    override = os.environ.get(f"{name.upper().replace('-', '_')}_SRC", "").strip()
    candidates = [Path(override)] if override else []
    candidates.append(ROOT.parent / name)
    for path in candidates:
        if path.is_dir():
            return path
    return None


def load_module():
    spec = importlib.util.spec_from_file_location(
        "voice_pipeline_under_test", Path(__file__).with_name("voice_pipeline.py")
    )
    mod = importlib.util.module_from_spec(spec)
    assert spec.loader is not None
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _with_agent_phone():
    phone = _sibling("agent-phone")
    minipae = _sibling("minipae")
    if phone is None or minipae is None:
        return False
    for path in (str(phone), str(minipae)):
        if path not in sys.path:
            sys.path.insert(0, path)
    try:
        import agent_phone  # noqa: F401
    except Exception:
        return False
    return True


class VoicePipelineUnitTests(unittest.TestCase):
    """Our side of the contract, with a stand-in router."""

    def setUp(self):
        self.mod = load_module()

    def test_start_call_keeps_public_refs_only(self):
        started = []
        pipeline = self.mod.CardVoicePipeline(
            stt=lambda h: "stt", agent=lambda h, text: "ok", tts=lambda h, text: "tts",
            on_start=started.append, tenant="eco",
        )

        class Session:
            session_id = "s1"
            did = "+15550100100"
            agent_pubkey_hex = "aa" * 32
            sid = "sid:eco-voice-reception"
            card_id = "sha256:" + "b" * 64

        handle = pipeline.start_call(Session())
        self.assertEqual(handle.did, "+15550100100")
        self.assertEqual(handle.sid, "sid:eco-voice-reception")
        self.assertEqual([h.session_id for h in pipeline.live_calls()], ["s1"])
        self.assertEqual([h.session_id for h in started], ["s1"])
        pipeline.end_call(Session())
        self.assertEqual(list(pipeline.live_calls()), [])

    def test_incomplete_session_is_refused(self):
        pipeline = self.mod.CardVoicePipeline(
            stt=lambda h: None, agent=lambda h, t: "", tts=lambda h, t: None
        )

        class Session:
            session_id = ""
            did = "+15550100100"
            agent_pubkey_hex = "aa" * 32
            sid_id = "sid_eco"
            card_id = "dna_eco"

        with self.assertRaises(self.mod.PipelineUnavailable):
            pipeline.start_call(Session())

    def test_accept_call_reports_refusal_as_a_value(self):
        class Router:
            def route(self, did):
                raise LookupError("no route")

            def answer(self, session):  # pragma: no cover - not reached
                return session

        result = self.mod.accept_call(Router(), UNMAPPED_DID)
        self.assertFalse(result["accepted"])
        self.assertEqual(result["code"], "LookupError")

    def test_watcher_calls_the_hook_once_per_restart(self):
        calls = []

        class Router:
            def pbx_restarted(self, reason="pbx_restart"):
                calls.append(reason)
                return ("closed-a", "closed-b")

        state = {"running": True}
        watcher = self.mod.PbxRestartWatcher(Router(), lambda: state["running"])
        self.assertEqual(watcher.poll(), 0)      # first sight: running
        state["running"] = False
        self.assertEqual(watcher.poll(), 0)      # down, not a restart yet
        state["running"] = True
        self.assertEqual(watcher.poll(), 2)      # up again: one hook call
        self.assertEqual(watcher.poll(), 0)      # steady state: no repeat
        self.assertEqual(calls, ["pbx_restart"])


@unittest.skipUnless(_with_agent_phone(), "agent-phone checkout (and minipae) not available")
class InboundRouterIntegrationTests(unittest.TestCase):
    """Real router: mapped DID accepted, unmapped and unbound refused."""

    def setUp(self):
        self.mod = load_module()
        self.started = []
        self.ended = []
        self.pipeline = self.mod.CardVoicePipeline(
            stt=lambda h: "stt",
            agent=lambda h, text: "ok",
            tts=lambda h, text: "tts",
            on_start=self.started.append,
            tenant="eco",
        )
        # Track end_call without changing the port's behaviour.
        original_end = self.pipeline.end_call
        self.pipeline.end_call = lambda session: (self.ended.append(session.session_id), original_end(session))[1]
        self.router = self.mod.build_router(
            "eco", pipeline=self.pipeline, did_map=DID_MAP, bindings=SID_CARDS
        )

    def test_mapped_did_is_accepted_and_reaches_the_pipeline(self):
        result = self.mod.accept_call(self.router, MAPPED_DID)
        self.assertTrue(result["accepted"], result)
        # Canonical binding form: underscore SID id, the card ID (not a digest) and
        # the acting hash, carried so grounding can re-check it. D9 is settled at
        # agent-phone c05de82: card_id is the id again and the digest is card_hash.
        self.assertEqual(result["sid_id"], "sid_eco-voice-reception")
        self.assertEqual(result["card_id"], "dna_eco_voice")
        self.assertEqual(len(result["acting_hash"]), 64)
        self.assertEqual(len(self.pipeline.live_calls()), 1)
        self.assertEqual(self.started[0].did, MAPPED_DID)

    def test_unmapped_did_is_refused_before_audio(self):
        result = self.mod.accept_call(self.router, UNMAPPED_DID)
        self.assertFalse(result["accepted"])
        self.assertEqual(result["code"], "UnmappedDidError")
        self.assertEqual(list(self.pipeline.live_calls()), [])
        self.assertEqual(self.started, [])

    def test_binding_signatures_verify_against_agent_phone_fixtures(self):
        """The door-side check must accept agent-phone's own records.

        Their fixtures are signed over the amended body with throwaway keys (the
        private halves are discarded), so the signer is pinned from each record's
        `signer_pubkey`: that is exactly what a deployment verifies against, and
        it proves the canonical-body rule agrees across the two implementations.
        """
        import json as _json

        phone_dir = _sibling("agent-phone")
        fixture = phone_dir / "fixtures" / "agent_bindings.json" if phone_dir else None
        if fixture is None or not fixture.is_file():
            self.skipTest("agent-phone fixtures not available")
        records = _json.loads(fixture.read_text())
        self.assertTrue(records, "their fixture is empty")
        self.assertTrue(any(r.get("signature") for r in records), "their fixtures are unsigned")
        phone = self.mod._agent_phone()
        # No exception means every signed record verified on the bytes as written.
        self.mod._verify_binding_signatures(phone, records)

    def test_mapped_did_without_sid_card_is_refused(self):
        # +15550100101 is mapped to an agent that has no SID/CARD binding.
        result = self.mod.accept_call(self.router, "+15550100101")
        self.assertFalse(result["accepted"])
        self.assertEqual(result["code"], "UnboundIdentityError")
        self.assertEqual(list(self.pipeline.live_calls()), [])

    def test_hangup_ends_the_pipeline_call(self):
        result = self.mod.accept_call(self.router, MAPPED_DID)
        session = self.router._sessions[result["session_id"]]  # noqa: SLF001 - test inspection
        self.router.hangup(session)
        self.assertEqual(self.ended, [result["session_id"]])
        self.assertEqual(list(self.pipeline.live_calls()), [])

    def test_pbx_restart_closes_live_calls(self):
        first = self.mod.accept_call(self.router, MAPPED_DID)
        self.assertTrue(first["accepted"])
        closed = self.mod.pbx_restarted(self.router)
        self.assertEqual(closed, 1)
        self.assertEqual(self.ended, [first["session_id"]])
        self.assertEqual(self.mod.pbx_restarted(self.router), 0)


if __name__ == "__main__":
    unittest.main()
