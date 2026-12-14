"""§7C loopback proof: a fake FreeSWITCH event socket on 127.0.0.1 drives the
supervisor; agent-phone's real router (when the sibling checkout is present)
closes live calls on the down->up transition, exactly once per restart."""
import importlib.util, os, socket, sys, threading, unittest
from pathlib import Path
ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "infra"))

def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec); sys.modules[spec.name] = mod; spec.loader.exec_module(mod); return mod

sup = _load("freeswitch_supervisor_under_test", ROOT / "infra" / "freeswitch_supervisor.py")
vp = _load("voice_pipeline_for_supervisor", ROOT / "infra" / "voice_pipeline.py")
TEST_PW = "test-esl-password-do-not-print"

class FakeEsl(threading.Thread):
    """Loopback event-socket stand-in: banner + auth, toggleable up/down."""
    def __init__(self):
        super().__init__(daemon=True)
        self.up = True
        self.seen_auth = []
        self.sock = socket.socket(); self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0)); self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
    def run(self):
        while True:
            try: conn, _ = self.sock.accept()
            except OSError: return
            with conn:
                if not self.up:
                    continue  # accept + hang up: probe sees no banner -> down
                conn.sendall(b"auth/request\n")
                try: line = conn.recv(4096).decode("utf-8", "ignore").strip()
                except OSError: continue
                self.seen_auth.append(line)
                conn.sendall(b"+OK accepted\n" if line == f"auth {TEST_PW}" else b"-ERR bad auth\n")
    def stop(self):
        try: self.sock.close()
        except OSError: pass

class RecordingRouter:
    def __init__(self): self.calls = []
    def pbx_restarted(self, reason="pbx_restart"):
        self.calls.append(reason); return ("s1", "s2")

class SupervisorLoopbackTests(unittest.TestCase):
    def setUp(self):
        self.esl = FakeEsl(); self.esl.start()
        os.environ["FREESWITCH_ESL_PASSWORD"] = TEST_PW
    def tearDown(self):
        self.esl.stop(); os.environ.pop("FREESWITCH_ESL_PASSWORD", None)
    def test_probe_auth_and_password_never_printed(self):
        self.assertTrue(sup.esl_probe("127.0.0.1", self.esl.port))
        self.assertIn(f"auth {TEST_PW}", self.esl.seen_auth)
    def test_down_up_calls_router_once_per_restart(self):
        router = RecordingRouter()
        s = sup.FreeSwitchSupervisor(router, port=self.esl.port, poll_interval=0)
        self.assertEqual(s.poll_once(), 0)      # first sight: up, no restart
        self.esl.up = False
        self.assertEqual(s.poll_once(), 0)      # down: not a restart
        self.esl.up = True
        self.assertEqual(s.poll_once(), 2)      # up again: hook fires once
        self.assertEqual(s.poll_once(), 0)      # steady: no repeat
        self.assertEqual(router.calls, ["pbx_restart"])
        self.esl.up = False; s.poll_once(); self.esl.up = True
        self.assertEqual(s.poll_once(), 2)      # second restart fires again
        self.assertEqual(router.calls, ["pbx_restart", "pbx_restart"])
    def test_non_loopback_refused_by_name(self):
        with self.assertRaises(ValueError):
            sup.FreeSwitchSupervisor(RecordingRouter(), host="203.0.113.10", port=self.esl.port)

def _with_agent_phone():
    phone = ROOT.parent / "agent-phone"; mini = ROOT.parent / "minipae"
    if not (phone.is_dir() and mini.is_dir()): return False
    for p in (str(phone), str(mini)):
        if p not in sys.path: sys.path.insert(0, p)
    try: import agent_phone  # noqa
    except Exception: return False
    return True

@unittest.skipUnless(_with_agent_phone(), "agent-phone checkout (and minipae) not available")
class SupervisorRealRouterTests(unittest.TestCase):
    def test_restart_closes_live_calls_on_the_real_router(self):
        esl = FakeEsl(); esl.start(); os.environ["FREESWITCH_ESL_PASSWORD"] = TEST_PW
        try:
            ended = []
            pipeline = vp.CardVoicePipeline(stt=lambda h: "stt", agent=lambda h, t: "ok", tts=lambda h: "tts",
                                            on_start=lambda s: None, tenant="eco")
            orig_end = pipeline.end_call
            pipeline.end_call = lambda s: (ended.append(s.session_id), orig_end(s))[1]
            router = vp.build_router("eco", pipeline=pipeline,
                did_map=ROOT / "infra" / "fixtures" / "telephony" / "did_routes.json",
                bindings=ROOT / "infra" / "fixtures" / "telephony" / "sid_cards" / "eco.json")
            first = vp.accept_call(router, "+15550100100")
            self.assertTrue(first["accepted"], first)
            s = sup.FreeSwitchSupervisor(router, port=esl.port, poll_interval=0)
            self.assertEqual(s.poll_once(), 0)          # up: call lives
            self.assertEqual(len(pipeline.live_calls()), 1)
            esl.up = False; self.assertEqual(s.poll_once(), 0)
            esl.up = True
            self.assertEqual(s.poll_once(), 1)          # restart: router hook closes it
            self.assertEqual(ended, [first["session_id"]])
            self.assertEqual(list(pipeline.live_calls()), [])
            self.assertEqual(s.poll_once(), 0)          # idempotent steady state
        finally:
            esl.stop(); os.environ.pop("FREESWITCH_ESL_PASSWORD", None)

if __name__ == "__main__": unittest.main()
