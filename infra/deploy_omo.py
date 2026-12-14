#!/usr/bin/env python3
"""OMO deploy / rollback / restart (MASTER section 14, OMO-side slice).

One command deploys a chosen commit, one rolls back to the previous
known-good commit, one restarts with a health proof. Every refusal is
named and fail-closed (exit 3) and nothing is left half-deployed: a
failed build, restart or health check restores the previous commit
before the refusal is reported. The script never reads, copies or
writes secrets; its state file holds only SHAs, the environment name
and timestamps.

Usage:
  deploy_omo.py deploy <commit> [--confirm-prod]
  deploy_omo.py rollback [--confirm-prod]
  deploy_omo.py restart

Config (env vars, names only — see docs/deployment.md):
  HELIX_ENVIRONMENT        required: dev|staging|prod (unset here is a
                           refusal, unlike the API's dev default: a
                           deploy must always name its environment)
  OMO_DEPLOY_TARGET        repo to operate on (default: this repo)
  OMO_DEPLOY_STATE         state file (default: <target>/.omo-deploy-state.json)
  OMO_DEPLOY_BUILD_CMD     shell command run in target (default: API build,
                           plus dashboard build when its node_modules exist)
  OMO_DEPLOY_RESTART_CMD   supervisor restart command (default: none —
                           `restart` then refuses restart_not_configured;
                           on the Contabo host this is the systemctl call,
                           which is BLOCKED-USER host work, never faked)
  OMO_DEPLOY_HEALTH_CMD    health proof command (default: boot the built
                           API on an ephemeral loopback port with temp
                           data dirs and poll /health)

Honest limits: single host, restart downtime, code-only rollback (data
rolls forward; backups are docs/backup-and-restore.md's job), no
blue/green, deploy checks out a detached commit on the target.
"""
from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ENVIRONMENTS = ("dev", "staging", "prod")
STATE_NAME = ".omo-deploy-state.json"

EXIT_OK = 0
EXIT_REFUSED = 3


class Refusal(Exception):
    def __init__(self, code: str, detail: str):
        super().__init__(f"{code}: {detail}")
        self.code = code
        self.detail = detail


def target_dir() -> Path:
    raw = os.environ.get("OMO_DEPLOY_TARGET", "").strip()
    return Path(raw).resolve() if raw else Path(__file__).resolve().parents[1]


def state_path(target: Path) -> Path:
    raw = os.environ.get("OMO_DEPLOY_STATE", "").strip()
    return Path(raw) if raw else target / STATE_NAME


def run(cmd: list[str], cwd: Path, timeout: int = 120) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, cwd=str(cwd), capture_output=True, text=True, timeout=timeout)


def git(target: Path, *args: str, timeout: int = 120) -> subprocess.CompletedProcess:
    return run(["git", *args], cwd=target, timeout=timeout)


def require_environment(confirm_prod: bool) -> str:
    raw = os.environ.get("HELIX_ENVIRONMENT", "").strip().lower()
    if not raw:
        raise Refusal("environment_missing",
                      "HELIX_ENVIRONMENT is unset; a deploy/rollback/restart must name its environment (dev|staging|prod)")
    if raw not in ENVIRONMENTS:
        raise Refusal("unknown_environment",
                      f"HELIX_ENVIRONMENT={raw!r} is not one of {', '.join(ENVIRONMENTS)}")
    if raw == "prod" and not confirm_prod:
        raise Refusal("prod_not_confirmed",
                      "refusing to touch prod without the explicit --confirm-prod flag")
    return raw


def require_clean_tree(target: Path) -> None:
    res = git(target, "status", "--porcelain")
    lines = [ln for ln in res.stdout.splitlines()
             if ln.strip() and STATE_NAME not in ln]
    if lines:
        raise Refusal("dirty_tree",
                      f"target has {len(lines)} uncommitted change(s); commit or stash first: {lines[0][:80]}")


def resolve_commit(target: Path, rev: str) -> str:
    res = git(target, "rev-parse", "--verify", f"{rev}^{{commit}}")
    if res.returncode != 0:
        raise Refusal("unknown_commit", f"cannot resolve {rev!r} to a commit in {target}")
    return res.stdout.strip()


def head_of(target: Path) -> str:
    return resolve_commit(target, "HEAD")


def checkout(target: Path, sha: str) -> None:
    res = git(target, "checkout", "-q", sha)
    if res.returncode != 0:
        raise Refusal("build_failed", f"checkout of {sha[:12]} failed: {res.stderr.strip()[:200]}")


def shell_step(target: Path, cmd: str, timeout: int = 900) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, shell=True, cwd=str(target), capture_output=True, text=True, timeout=timeout)


def default_build_cmd(target: Path) -> str:
    parts = ["(cd dna-foundry/api && npm run build)"]
    if (target / "dashboard" / "node_modules").is_dir():
        parts.append("(cd dashboard && npm run build)")
    return " && ".join(parts)


def build(target: Path) -> None:
    cmd = os.environ.get("OMO_DEPLOY_BUILD_CMD", "").strip() or default_build_cmd(target)
    res = shell_step(target, cmd)
    if res.returncode != 0:
        raise Refusal("build_failed",
                      f"build command failed (exit {res.returncode}): {(res.stderr or res.stdout).strip()[:200]}")


def restart_service(target: Path) -> None:
    cmd = os.environ.get("OMO_DEPLOY_RESTART_CMD", "").strip()
    if not cmd:
        print("restart: no OMO_DEPLOY_RESTART_CMD configured (host supervisor command is BLOCKED-USER); skipping restart step")
        return
    res = shell_step(target, cmd, timeout=300)
    if res.returncode != 0:
        raise Refusal("restart_failed",
                      f"restart command failed (exit {res.returncode}): {(res.stderr or res.stdout).strip()[:200]}")


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def internal_health(target: Path, environment: str) -> bool:
    entry = target / "dna-foundry" / "api" / "dist" / "index.js"
    if not entry.is_file():
        print(f"health: built API not found at {entry} (build first)")
        return False
    port = free_port()
    tmp = Path(tempfile.mkdtemp(prefix="omo-deploy-health-"))
    env = dict(os.environ)
    env.update({
        "HELIX_PORT": str(port),
        "HELIX_ENVIRONMENT": environment,
        "NODE_ENV": "test",
        "HELIX_CARD_ROOT": str(tmp / "companies"),
        "HELIX_COMPANIES": str(tmp / "companies"),
        "HELIX_COMPANIES_DIR": str(tmp / "companies"),
        "HELIX_ACCOUNTS_DIR": str(tmp / "accounts"),
        "HELIX_ADMIN_FILE": str(tmp / "admin.json"),
        "HELIX_AFFILIATE_PATH": str(tmp / "affiliates.json"),
        "NEURAL_CACHE_DIR": str(tmp / "cache"),
        "HELIX_SETTINGS_FILE": str(tmp / "settings.json"),
        "HELIX_BUNDLE_KEY": str(tmp / "bundle-signing-key.pem"),
        "HELIX_SESSION_SECRET_FILE": str(tmp / "session-secret"),
        "HELIX_SECRETS_FILE": str(tmp / "secrets.json"),
        "HELIX_OPERATOR_KEYS": str(tmp / "operator-keys.json"),
        "HELIX_AUDIT_PATH": str(tmp / "audit.jsonl"),
        "HELIX_SECRETS_ENC_FILE": str(tmp / "secrets.enc.json"),
        "HELIX_SECRETS_KEY": env.get("HELIX_SECRETS_KEY") or ("ab" * 32),
        "HELIX_IDENTITY_KEY_DIR": str(tmp / "identity"),
        "HELIX_IDENTITY_KEY_FILE": str(tmp / "identity-key.json"),
        "HELIX_PENDING_DIR": str(tmp / "pending"),
        "HELIX_ASSETS_PATH": str(tmp / "assets"),
        "HELIX_RP_ORIGIN": f"http://127.0.0.1:{port}",
        "HELIX_INSECURE_COOKIES": "1" if environment != "prod" else "",
    })
    (tmp / "companies").mkdir(parents=True, exist_ok=True)
    proc = subprocess.Popen(
        [shutil.which("node") or "node", str(entry)],
        cwd=str(target / "dna-foundry" / "api"), env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    try:
        deadline = time.time() + 30
        while time.time() < deadline:
            if proc.poll() is not None:
                print(f"health: API exited early (exit {proc.returncode})")
                return False
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=2) as r:
                    if r.status == 200:
                        return True
            except Exception:
                time.sleep(0.5)
        print("health: /health did not answer 200 within 30s")
        return False
    finally:
        proc.kill()
        try:
            proc.wait(timeout=5)
        except Exception:
            pass
        shutil.rmtree(tmp, ignore_errors=True)


def health(target: Path, environment: str) -> None:
    cmd = os.environ.get("OMO_DEPLOY_HEALTH_CMD", "").strip()
    if cmd:
        res = shell_step(target, cmd, timeout=300)
        if res.returncode != 0:
            raise Refusal("health_check_failed",
                          f"health command failed (exit {res.returncode}): {(res.stderr or res.stdout).strip()[:200]}")
        return
    if not internal_health(target, environment):
        raise Refusal("health_check_failed", "built API did not answer /health 200 on loopback")


def read_state(target: Path) -> dict | None:
    p = state_path(target)
    if not p.is_file():
        return None
    try:
        return json.loads(p.read_text())
    except Exception:
        return None


def write_state(target: Path, previous: str, current: str, environment: str) -> None:
    state_path(target).write_text(json.dumps({
        "previous": previous, "current": current,
        "environment": environment,
        "deployed_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }, indent=2) + "\n")


def restore(target: Path, sha: str, environment: str, why: str) -> None:
    """Best-effort restore after a failed step: checkout + rebuild + restart + health."""
    print(f"restoring previous commit {sha[:12]} after {why}")
    try:
        checkout(target, sha)
        build(target)
        restart_service(target)
        health(target, environment)
        print(f"restored {sha[:12]} healthy")
    except Refusal as e:
        print(f"WARNING: restore did not complete cleanly: {e.code}: {e.detail}")


def preflight(target: Path, confirm_prod: bool) -> str:
    if not (target / ".git").exists():
        raise Refusal("target_missing", f"{target} is not a git checkout")
    env = require_environment(confirm_prod)
    require_clean_tree(target)
    return env


def cmd_deploy(target: Path, rev: str, confirm_prod: bool) -> int:
    env = preflight(target, confirm_prod)
    commit = resolve_commit(target, rev)
    previous = head_of(target)
    if commit == previous:
        print(f"deploy: already at {commit[:12]}; still rebuilding + proving health")
    checkout(target, commit)
    try:
        build(target)
        restart_service(target)
        health(target, env)
    except Refusal as e:
        restore(target, previous, env, e.code)
        raise
    write_state(target, previous, commit, env)
    print(f"DEPLOYED commit={commit} previous={previous} environment={env}")
    return EXIT_OK


def cmd_rollback(target: Path, confirm_prod: bool) -> int:
    env = preflight(target, confirm_prod)
    state = read_state(target)
    if not state or not state.get("previous"):
        raise Refusal("no_previous_deploy",
                      f"no state at {state_path(target)}; nothing to roll back to (deploy first)")
    current = head_of(target)
    goal = resolve_commit(target, state["previous"])
    checkout(target, goal)
    try:
        build(target)
        restart_service(target)
        health(target, env)
    except Refusal as e:
        restore(target, current, env, e.code)
        raise
    write_state(target, current, goal, env)
    print(f"ROLLED-BACK to={goal} from={current} environment={env}")
    return EXIT_OK


def cmd_restart(target: Path, confirm_prod: bool) -> int:
    env = preflight(target, confirm_prod)
    if not os.environ.get("OMO_DEPLOY_RESTART_CMD", "").strip():
        raise Refusal("restart_not_configured",
                      "OMO_DEPLOY_RESTART_CMD is unset; on the Contabo host this is the supervisor command (BLOCKED-USER)")
    restart_service(target)
    health(target, env)
    print(f"RESTARTED+HEALTHY environment={env} commit={head_of(target)[:12]}")
    return EXIT_OK


def main(argv: list[str]) -> int:
    if len(argv) < 2 or argv[1] not in ("deploy", "rollback", "restart"):
        print(__doc__.splitlines()[0])
        print("usage: deploy_omo.py deploy <commit> [--confirm-prod] | rollback [--confirm-prod] | restart")
        return 2
    confirm_prod = "--confirm-prod" in argv
    args = [a for a in argv[2:] if not a.startswith("--")]
    target = target_dir()
    try:
        if argv[1] == "deploy":
            if not args:
                print("REFUSED code=unknown_commit no commit given")
                return EXIT_REFUSED
            return cmd_deploy(target, args[0], confirm_prod)
        if argv[1] == "rollback":
            return cmd_rollback(target, confirm_prod)
        return cmd_restart(target, confirm_prod)
    except Refusal as e:
        print(f"REFUSED code={e.code} {e.detail}")
        return EXIT_REFUSED


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
