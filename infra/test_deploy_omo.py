"""Deploy/rollback/restart refusals + happy path (MASTER section 14).

Runs the real script against a throwaway git repo with stub build/
restart/health commands, so every named refusal is proven fail-closed
(HEAD unmoved, no state written) and the happy path proves deploy ->
rollback -> rollback (swap) actually moves HEAD and records state.
The real-repo proof (built API health boot) lives in the runbook run,
not here: this suite stays light enough to run in the infra sweep.
"""
from __future__ import annotations
import json, os, subprocess, sys, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "infra" / "deploy_omo.py"


def git(cwd: Path, *args: str) -> str:
    r = subprocess.run(["git", *args], cwd=str(cwd), capture_output=True, text=True, check=True)
    return r.stdout.strip()


class DeployOmoTest(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="omo-deploy-test-"))
        self.repo = self.tmp / "repo"
        self.repo.mkdir()
        git(self.repo, "init", "-q")
        git(self.repo, "config", "user.email", "t@t.invalid")
        git(self.repo, "config", "user.name", "t")
        (self.repo / "file.txt").write_text("a\n")
        git(self.repo, "add", "-A"); git(self.repo, "commit", "-qm", "A")
        self.sha_a = git(self.repo, "rev-parse", "HEAD")
        (self.repo / "file.txt").write_text("b\n")
        git(self.repo, "add", "-A"); git(self.repo, "commit", "-qm", "B")
        self.sha_b = git(self.repo, "rev-parse", "HEAD")
        git(self.repo, "checkout", "-q", self.sha_a)
        self.base_env = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.tmp),
            "OMO_DEPLOY_TARGET": str(self.repo),
            "OMO_DEPLOY_BUILD_CMD": "true",
            "OMO_DEPLOY_RESTART_CMD": "true",
            "OMO_DEPLOY_HEALTH_CMD": "true",
        }

    def run_deploy(self, *args, **env):
        e = {**self.base_env, **env}
        for k in ("HELIX_ENVIRONMENT",):
            if k not in env:
                e.pop(k, None)
        return subprocess.run([sys.executable, str(SCRIPT), *args],
                              capture_output=True, text=True, env=e, cwd=str(self.repo))

    def head(self):
        return git(self.repo, "rev-parse", "HEAD")

    def state(self):
        p = self.repo / ".omo-deploy-state.json"
        return json.loads(p.read_text()) if p.exists() else None

    def test_missing_environment_refused_and_head_unmoved(self):
        r = self.run_deploy("deploy", self.sha_b)
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("code=environment_missing", r.stdout)
        self.assertEqual(self.head(), self.sha_a); self.assertIsNone(self.state())

    def test_unknown_environment_and_unconfirmed_prod_refused(self):
        r = self.run_deploy("deploy", self.sha_b, HELIX_ENVIRONMENT="prd")
        self.assertEqual(r.returncode, 3); self.assertIn("code=unknown_environment", r.stdout)
        r = self.run_deploy("deploy", self.sha_b, HELIX_ENVIRONMENT="prod")
        self.assertEqual(r.returncode, 3); self.assertIn("code=prod_not_confirmed", r.stdout)
        self.assertEqual(self.head(), self.sha_a)

    def test_dirty_tree_and_unknown_commit_refused(self):
        (self.repo / "file.txt").write_text("dirty\n")
        r = self.run_deploy("deploy", self.sha_b, HELIX_ENVIRONMENT="dev")
        self.assertEqual(r.returncode, 3); self.assertIn("code=dirty_tree", r.stdout)
        (self.repo / "file.txt").write_text("a\n")
        r = self.run_deploy("deploy", "deadbeefdeadbeef", HELIX_ENVIRONMENT="dev")
        self.assertEqual(r.returncode, 3); self.assertIn("code=unknown_commit", r.stdout)
        self.assertEqual(self.head(), self.sha_a)

    def test_happy_deploy_then_rollback_swaps_state(self):
        r = self.run_deploy("deploy", self.sha_b, HELIX_ENVIRONMENT="dev")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("DEPLOYED", r.stdout)
        self.assertEqual(self.head(), self.sha_b)
        st = self.state()
        self.assertEqual(st["previous"], self.sha_a); self.assertEqual(st["current"], self.sha_b)
        self.assertEqual(st["environment"], "dev")
        r = self.run_deploy("rollback", HELIX_ENVIRONMENT="dev")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.head(), self.sha_a)
        self.assertEqual(self.state()["previous"], self.sha_b)  # swap: rollback of rollback works
        r = self.run_deploy("rollback", HELIX_ENVIRONMENT="dev")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.head(), self.sha_b)

    def test_build_failure_restores_head_and_writes_no_state(self):
        r = self.run_deploy("deploy", self.sha_b, HELIX_ENVIRONMENT="dev",
                            OMO_DEPLOY_BUILD_CMD="false")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("code=build_failed", r.stdout)
        self.assertEqual(self.head(), self.sha_a); self.assertIsNone(self.state())

    def test_health_failure_restores_head(self):
        r = self.run_deploy("deploy", self.sha_b, HELIX_ENVIRONMENT="dev",
                            OMO_DEPLOY_HEALTH_CMD="false")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("code=health_check_failed", r.stdout)
        self.assertEqual(self.head(), self.sha_a); self.assertIsNone(self.state())

    def test_restart_failure_restores_head(self):
        r = self.run_deploy("deploy", self.sha_b, HELIX_ENVIRONMENT="dev",
                            OMO_DEPLOY_RESTART_CMD="false")
        self.assertEqual(r.returncode, 3, r.stdout + r.stderr)
        self.assertIn("code=restart_failed", r.stdout)
        self.assertEqual(self.head(), self.sha_a)

    def test_rollback_without_state_and_restart_without_command_refused(self):
        r = self.run_deploy("rollback", HELIX_ENVIRONMENT="dev")
        self.assertEqual(r.returncode, 3); self.assertIn("code=no_previous_deploy", r.stdout)
        r = self.run_deploy("restart", HELIX_ENVIRONMENT="dev", OMO_DEPLOY_RESTART_CMD="")
        self.assertEqual(r.returncode, 3); self.assertIn("code=restart_not_configured", r.stdout)

    def test_restart_happy_path(self):
        r = self.run_deploy("restart", HELIX_ENVIRONMENT="staging")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("RESTARTED+HEALTHY", r.stdout)

    def test_prod_with_confirm_flag_deploys(self):
        r = self.run_deploy("deploy", "--confirm-prod", self.sha_b, HELIX_ENVIRONMENT="prod")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.head(), self.sha_b)


if __name__ == "__main__":
    unittest.main()
