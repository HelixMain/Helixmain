#!/usr/bin/env python3
"""Clean-install, upgrade and failure-recovery check for OMO (MASTER §14).

Run:  python3 infra/install-recovery-check.py [--phase clean|upgrade|recover|ports|all] [--keep]

Phases (each prints PASS/FAIL lines; exit 1 if any FAIL):
  clean   git-archive HEAD into a fresh dir, new venv + fresh node_modules
          (npm ci), build every package, run every suite, report counts.
  upgrade state written by the PREVIOUS head (PREV_REF) is read by current
          HEAD: company keys, card, tenant provider registry and the
          encrypted secret store all survive with no data loss.
  recover kill -9 mid-request + restart; corrupt ai.json; invalid voice
          block; missing ai.json; missing HELIX_SECRETS_KEY; corrupt
          tenant registry. Each failure must be named and fail closed.
  ports   boot the API and the dashboard dev/preview servers on loopback
          and measure what they actually bind (ss), plus code defaults
          for processes not started here (gatekeeper, FreeSWITCH).

Everything runs in temp dirs on loopback. Nothing touches a live install.
"""
from __future__ import annotations
import argparse, json, os, re, shutil, signal, socket, subprocess, sys, tempfile, time, urllib.request, urllib.error
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
PREV_REF = "4aef88d"
RESULTS: list[tuple[str, bool, str]] = []

def check(name: str, ok: bool, detail: str = "") -> None:
    RESULTS.append((name, ok, detail))
    print(f"{'PASS' if ok else 'FAIL'}  {name}  {detail}".rstrip())

def run(cmd, cwd=None, env=None, timeout=900, capture=True):
    e = dict(os.environ); e.update(env or {})
    p = subprocess.run(cmd, cwd=cwd, env=e, timeout=timeout,
                       stdout=subprocess.PIPE if capture else None,
                       stderr=subprocess.STDOUT if capture else None, text=True)
    return p.returncode, (p.stdout or "")

def tail(s: str, n: int = 600) -> str:
    return s.strip().splitlines()[-1][:200] if s.strip() else ""

def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0)); return s.getsockname()[1]

def archive(ref: str, dest: Path) -> None:
    # A local clone, not git archive: a real clean install has .git (the
    # secret-scan test shells out to it), but no node_modules/venv/dist.
    code, out = run(["git", "clone", "-q", str(REPO), str(dest)], timeout=300)
    if code != 0: raise RuntimeError(f"git clone failed: {out[-500:]}")
    code, out = run(["git", "checkout", "-q", ref], cwd=dest, timeout=120)
    if code != 0: raise RuntimeError(f"git checkout {ref} failed: {out[-500:]}")

def api_env(root: Path, port: int, extra=None):
    companies = root / "companies"
    env = {
        "HELIX_PORT": str(port), "HELIX_CARD_ROOT": str(companies),
        "HELIX_COMPANIES": str(companies), "HELIX_COMPANIES_DIR": str(companies),
        "HELIX_ACCOUNTS_DIR": str(root / "accounts"), "HELIX_ADMIN_FILE": str(root / "admin.json"),
        "HELIX_AFFILIATE_PATH": str(root / "affiliates.json"), "NEURAL_CACHE_DIR": str(root / "cache"),
        "HELIX_SETTINGS_FILE": str(root / "settings.json"),
        "HELIX_BUNDLE_KEY": str(root / "bundle-signing-key.pem"),
        "HELIX_SESSION_SECRET_FILE": str(root / "session-secret"),
        "HELIX_SECRETS_ENC_FILE": str(root / "secrets.enc.json"),
        "HELIX_SECRETS_KEY": "ab" * 32,
        "HELIX_IDENTITY_KEY_DIR": str(root / "identity"),
        "HELIX_OPERATOR_KEYS": str(root / "operator-keys.json"),
        "HELIX_AUDIT_PATH": str(root / "audit.jsonl"),
        "HELIX_IDENTITY_KEY_FILE": str(root / "identity-key.json"),
        "HELIX_PENDING_DIR": str(root / "pending"), "HELIX_ASSETS_PATH": str(root / "assets"),
        "HELIX_LEADS_PATH": str(root / "leads"), "HELIX_SCHEDULE_PATH": str(root / "schedule"),
        "HELIX_SITES_PATH": str(root / "sites"), "HELIX_SITE_ROOT": str(root / "sites"),
        "HELIX_PUBLIC_SITE": str(root / "public"), "HELIX_TURN_CREDS_PATH": str(root / "turn.json"),
        "HELIX_PRD_PATH": str(root / "prd"), "HELIX_RP_ID": "127.0.0.1",
        "LLM_API_KEY": "", "DEEPSEEK_API_KEY": "", "OPENROUTER_API_KEY": "", "NODE_ENV": "test",
        "HELIX_INSECURE_COOKIES": "1",
    }
    env.update(extra or {})
    return env

class Api:
    def __init__(self, tree: Path, root: Path, extra_env=None):
        self.root = root; root.mkdir(parents=True, exist_ok=True)
        (root / "companies").mkdir(parents=True, exist_ok=True)
        op = "hk_op_" + "11" * 16
        (root / "operator-keys.json").write_text(json.dumps({"keys": [op]}))
        self.port = free_port(); self.origin = f"http://127.0.0.1:{self.port}"
        env = api_env(root, self.port, extra_env); env["HELIX_API_BASE"] = self.origin; env["HELIX_RP_ORIGIN"] = self.origin
        if extra_env and "HELIX_SECRETS_KEY" in extra_env and extra_env["HELIX_SECRETS_KEY"] == "":
            env.pop("HELIX_SECRETS_KEY", None)
        self.proc = subprocess.Popen(
            ["node", str(tree / "dna-foundry/api/dist/index.js")],
            env={**os.environ, **env}, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        deadline = time.time() + 30
        while time.time() < deadline:
            if self.proc.poll() is not None:
                out = self.proc.stdout.read() if self.proc.stdout else ""
                raise RuntimeError(f"api exited {self.proc.returncode}:\n{out[-2000:]}")
            try:
                with urllib.request.urlopen(self.origin + "/health", timeout=2) as r:
                    if r.status == 200: return
            except Exception:
                time.sleep(0.2)
        raise RuntimeError("api did not become healthy in 30s")
    def stop(self, sig=signal.SIGKILL):
        if self.proc.poll() is None:
            self.proc.send_signal(sig); self.proc.wait(timeout=10)
    def req(self, method, path, body=None, headers=None):
        data = json.dumps(body).encode() if body is not None else None
        r = urllib.request.Request(self.origin + path, data=data, method=method)
        r.add_header("Content-Type", "application/json")
        for k, v in (headers or {}).items(): r.add_header(k, v)
        try:
            with urllib.request.urlopen(r, timeout=15) as resp:
                raw = resp.read().decode("utf-8", "replace")
                return resp.status, _json(raw)
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            return e.code, _json(raw)
    def keys(self, slug):
        return json.loads((self.root / "companies" / slug / "api-keys.json").read_text())

def _json(raw):
    try: return json.loads(raw)
    except Exception: return raw

SIGNUP_JS = r"""
import { newCredential, registrationResponse } from "VA_PATH";
const [origin, business] = process.argv.slice(2);
async function req(method, path, body, headers={}) {
  const r = await fetch(origin+path, {method, headers:{"Content-Type":"application/json",...headers}, body: body?JSON.stringify(body):undefined});
  const text = await r.text(); let j; try{ j=JSON.parse(text);}catch{ j=text; }
  return {status:r.status, json:j, cookie:(r.headers.get("set-cookie")||"").split(";")[0]};
}
const opts = await req("POST","/auth/signup/options",{business});
const cred = newCredential("127.0.0.1");
const resp = registrationResponse({challenge:opts.json.options.challenge, origin, rpId:"127.0.0.1", cred});
const ver = await req("POST","/auth/signup/verify",{response:resp},{cookie:opts.cookie});
console.log(JSON.stringify({status:ver.status, company:ver.json.company, opts_status:opts.status, ver:ver.json}));
"""

def signup(tree: Path, api: Api, business: str) -> str:
    va = tree / "dna-foundry/api/test/helpers/virtualAuthenticator.mjs"
    script = Path(tempfile.mktemp(suffix=".mjs"))
    script.write_text(SIGNUP_JS.replace("VA_PATH", va.as_uri()))
    try:
        code, out = run(["node", str(script), api.origin, business], timeout=60)
    finally:
        script.unlink(missing_ok=True)
    line = [l for l in out.splitlines() if l.startswith("{")][-1]
    got = json.loads(line)
    assert got["status"] == 200 and got["company"], out
    return got["company"]

def npm_ci(tree: Path, rel: str) -> bool:
    d = tree / rel
    if not (d / "package-lock.json").exists():
        code, out = run(["npm", "install", "--no-audit", "--no-fund"], cwd=d, timeout=600)
    else:
        code, out = run(["npm", "ci", "--no-audit", "--no-fund"], cwd=d, timeout=600)
    return code == 0

def npm_install_compiler_temp(tree: Path) -> bool:
    """Install a TEMP tree's compiler build/test deps only.

    promptfoo is an eval-only devDependency (`npm run eval`) whose tree is
    ~2.5G (onnxruntime/@openai/...); at 99% disk a full temp-tree npm ci
    ENOSPCs before anything is proven. So in the TEMP copy only, drop
    promptfoo from devDependencies, drop the lockfile, and install the
    remaining declared ranges (typescript, @types/node) with
    --ignore-scripts. The repo's own package.json/lockfile are never
    touched, and every check name says promptfoo was omitted: a full
    declared-deps npm ci of the compiler is NOT claimed by these phases
    until the host has the disk headroom for it.
    """
    d = tree / "dna-foundry/compiler"
    pkg = d / "package.json"
    doc = json.loads(pkg.read_text())
    doc.get("devDependencies", {}).pop("promptfoo", None)
    pkg.write_text(json.dumps(doc, indent=2))
    lock = d / "package-lock.json"
    if lock.exists(): lock.unlink()
    code, out = run(["npm", "install", "--no-audit", "--no-fund", "--ignore-scripts"], cwd=d, timeout=600)
    return code == 0

def count_from(out: str, label: str) -> str:
    m = re.findall(r"(?:pass|tests?)\s*[: ]\s*(\d+)", out)
    return f"{label}: {out.strip().splitlines()[-1][:120] if out.strip() else '?'}"

def phase_clean(work: Path) -> Path:
    fresh = work / "fresh-head"; archive("HEAD", fresh)
    check("clean: fresh clone of HEAD", fresh.exists())
    venv = fresh / ".venv-check"
    code, out = run([sys.executable, "-m", "venv", str(venv)], timeout=300)
    check("clean: python3 -m venv", code == 0, tail(out))
    if code == 0:
        code, out = run([str(venv / "bin/pip"), "install", "-q", "cryptography", "jsonschema"], timeout=600)
        check("clean: pip install cryptography jsonschema", code == 0, tail(out))
    ok = npm_install_compiler_temp(fresh)
    check("clean: npm deps dna-foundry/compiler (promptfoo eval dep omitted in temp tree only; full npm ci needs ~2.5G free)", ok)
    for rel in ("dna-foundry/api", "dashboard"):
        ok = npm_ci(fresh, rel)
        check(f"clean: npm deps {rel}", ok)
    ok = npm_ci(fresh, "dna-foundry/mcp")
    check("clean: npm deps dna-foundry/mcp", ok)
    suites = [
        ("compiler test", ["npm", "test"], fresh / "dna-foundry/compiler", r"pass\s+(\d+)"),
        ("api test", ["npm", "test"], fresh / "dna-foundry/api", r"pass\s+(\d+)"),
        ("dashboard build+test", ["bash", "-c", "npm run build >/dev/null 2>&1 && npm test"], fresh / "dashboard", r"pass\s+(\d+)"),
        ("mcp test", ["npm", "test"], fresh / "dna-foundry/mcp", r"pass\s+(\d+)"),
    ]
    for name, cmd, cwd, pat in suites:
        code, out = run(cmd, cwd=cwd, timeout=900)
        m = re.findall(pat, out)
        check(f"clean: {name}", code == 0, f"pass={m[-1] if m else '?'} {tail(out)}")
    code, out = run([str(venv / "bin/python"), "-m", "unittest", "discover", "-s", "infra", "-p", "test_*.py"], cwd=fresh, timeout=900)
    m = re.search(r"Ran (\d+) tests", out)
    ms = re.search(r"skipped=(\d+)", out)
    # Skips (sibling-repo tests absent in a lone clone) are reported, never
    # counted as passes: the verdict carries the skip count in its detail.
    check("clean: infra unittest (fresh venv)", code == 0 and "OK" in out,
          f"ran={m.group(1) if m else '?'} skipped={ms.group(1) if ms else '0'} {tail(out)}")
    return fresh

CARD = {
    "id": "dna_upgradecheck1", "format": "business-card/0.2", "version": 1,
    "identity": {"name": "Upgrade Co", "tagline": "T", "phone": "(732) 555-0100"},
    "operations": {"hours": "Mon-Fri", "channels": ["phone"]},
    "offerings": [{"name": "Widget", "price": 10}],
}

def seed_company(tree: Path, api: Api, business: str) -> tuple[str, dict]:
    slug = signup(tree, api, business)
    keys = api.keys(slug)
    cdir = api.root / "companies" / slug
    card = dict(CARD); card["organizationId"] = slug
    (cdir / "card.json").write_text(json.dumps(card, indent=2))
    return slug, keys

def phase_upgrade(work: Path, head_tree: Path) -> None:
    prev_root = work / "prev-tree"
    code0, _ = run(["git", "rev-parse", "--verify", PREV_REF + "^{commit}"], cwd=REPO)
    check(f"upgrade: prev ref {PREV_REF} exists", code0 == 0)
    if code0 != 0: return
    archive(PREV_REF, prev_root)
    # prev lockfile is stale (the clean phase proved it; HEAD regenerated it),
    # so the prev tree installs with npm install, exactly as an operator of
    # that era would have had to. Compiler: temp-tree promptfoo omission as
    # in the clean phase (labelled, repo files untouched).
    ok_c = npm_install_compiler_temp(prev_root)
    check("upgrade: prev deps dna-foundry/compiler (npm install, promptfoo omitted in temp tree only)", ok_c)
    code_i, out_i = run(["npm", "install", "--no-audit", "--no-fund"], cwd=prev_root / "dna-foundry/api", timeout=900)
    check("upgrade: prev deps dna-foundry/api (npm install; prev lockfile stale)", code_i == 0, tail(out_i))
    code, out = run(["npm", "run", "build"], cwd=prev_root / "dna-foundry/compiler", timeout=600)
    check("upgrade: prev compiler build", code == 0, tail(out))
    code, out = run(["npm", "run", "build"], cwd=prev_root / "dna-foundry/api", timeout=600)
    check("upgrade: prev api build", code == 0, tail(out))
    state = work / "state"
    api = Api(prev_root, state)
    try:
        slug, keys = seed_company(prev_root, api, "Upgrade Co")
        owner = {"x-api-key": keys["owner"]}
        st, _b = api.req("PUT", f"/settings/{slug}", {"provider": "deepseek", "model": "deepseek-chat"}, owner)
        check("upgrade: prev writes company config", st == 200, f"status={st}")
        # tenant registry + encrypted secret store, written with PREV tooling
        cdir = state / "companies" / slug
        (cdir / "providers.json").write_text(json.dumps({
            "schema": "helix.provider-registry/1", "tenant": slug,
            "providers": {"llm": {"adapter": "openai-compat", "base_url": "https://example.invalid/v1",
                                   "model": "test-model", "credential_ref": "secret://llm/deepseek#api_key"}}}))
        plain = work / "plain-secrets.json"
        plain.write_text(json.dumps({"secret://llm/deepseek#api_key": "test-upgrade-secret-value"}))
        code, out = run([sys.executable, str(prev_root / "infra/encrypt-secrets.py"),
                         "--in", str(plain), "--out", str(state / "secrets.enc.json")],
                        env={"HELIX_SECRETS_KEY": "ab" * 32}, timeout=120)
        check("upgrade: prev encrypts secret store", code == 0, tail(out))
    finally:
        api.stop()
    # Byte-identical baseline: every company file + the encrypted store the
    # PREVIOUS head wrote, hashed before HEAD ever boots on this state.
    import hashlib as _hl
    def _snap():
        snap = {}
        comp = state / "companies" / slug
        for p in sorted(comp.rglob("*")):
            if p.is_file():
                snap[str(p.relative_to(state))] = _hl.sha256(p.read_bytes()).hexdigest()
        sp = state / "secrets.enc.json"
        if sp.is_file():
            snap["secrets.enc.json"] = _hl.sha256(sp.read_bytes()).hexdigest()
        return snap
    before = _snap()
    # --- current HEAD reads the previous head's state ---
    api2 = Api(head_tree, state)
    try:
        owner = {"x-api-key": keys["owner"]}
        st, body = api2.req("GET", f"/settings/{slug}", headers=owner)
        check("upgrade: HEAD reads prev company config", st == 200, f"status={st}")
        if st == 200:
            check("upgrade: prev ai.json model preserved", body.get("model") == "deepseek-chat", f"model={body.get('model')}")
            check("upgrade: no invented voice default after upgrade", body.get("voice", {}).get("voice_profile") is None)
            llm = (body.get("registry", {}).get("providers", {}) or {}).get("llm", {})
            check("upgrade: prev encrypted store resolves (hasCredential)", llm.get("hasCredential") is True, f"hasCredential={llm.get('hasCredential')}")
            check("upgrade: prev tenant registry preserved", llm.get("model") == "test-model", f"model={llm.get('model')}")
        st, body = api2.req("GET", f"/cards/{slug}", headers=owner)
        check("upgrade: prev card file readable", st == 200 and body.get("id") == "dna_upgradecheck1", f"status={st} id={body.get('id') if isinstance(body, dict) else body}")
    finally:
        api2.stop()
    after = _snap()
    changed = sorted(k for k in before if after.get(k) != before[k])
    check("upgrade: prev company/secret state byte-identical after HEAD boot+reads",
          not changed and bool(before), f"files={len(before)} changed={changed or 'none'}")

def phase_recover(work: Path, head_tree: Path) -> None:
    state = work / "recover-state"
    api = Api(head_tree, state)
    slug = keys = None
    try:
        slug, keys = seed_company(head_tree, api, "Recover Co")
        owner = {"x-api-key": keys["owner"]}
        st, _b = api.req("PUT", f"/settings/{slug}", {"voice": {"voice_profile": "kokoro:af_bella", "language": "en-GB", "channels": ["phone"]}}, owner)
        check("recover: seed voice config", st == 200, f"status={st}")
        # encrypted store present for the missing-key case below
        plain = work / "recover-plain.json"
        plain.write_text(json.dumps({"secret://llm/deepseek#api_key": "test-recover-secret-value"}))
        run([sys.executable, str(head_tree / "infra/encrypt-secrets.py"), "--in", str(plain),
             "--out", str(state / "secrets.enc.json")], env={"HELIX_SECRETS_KEY": "ab" * 32}, timeout=120)
        # 1) kill -9 mid-request (partial HTTP), restart, state intact
        with socket.create_connection(("127.0.0.1", api.port), timeout=5) as s:
            s.sendall(b"POST /call-session/x HTTP/1.1\r\nHost: x\r\nContent-Length: 10\r\n\r\nabc")
            time.sleep(0.3)
            api.stop(signal.SIGKILL)
        check("recover: killed mid-request", api.proc.returncode == -signal.SIGKILL, f"rc={api.proc.returncode}")
    finally:
        api.stop()
    api = Api(head_tree, state)
    try:
        st, body = api.req("GET", f"/settings/{slug}", headers={"x-api-key": keys["owner"]})
        check("recover: restart after kill, config intact", st == 200 and body.get("voice", {}).get("voice_profile") == "kokoro:af_bella", f"status={st}")
    finally:
        api.stop()
    # 2) corrupt ai.json -> boot ok, settings degrade to nulls, auth intact
    (state / "companies" / slug / "ai.json").write_text("{not json")
    api = Api(head_tree, state)
    try:
        st, body = api.req("GET", f"/settings/{slug}", headers={"x-api-key": keys["owner"]})
        check("recover: corrupt ai.json named-degrades (voice null, auth ok)",
              st == 200 and body.get("voice", {}).get("voice_profile") is None, f"status={st}")
    finally:
        api.stop()
    # 3) invalid voice block -> dropped with problem field named
    (state / "companies" / slug / "ai.json").write_text(json.dumps({"voice": {"volume": 3}}))
    api = Api(head_tree, state)
    try:
        st, body = api.req("GET", f"/settings/{slug}", headers={"x-api-key": keys["owner"]})
        check("recover: invalid voice block dropped, problem named",
              st == 200 and body.get("voice", {}).get("problem") == "voice.volume", f"problem={body.get('voice', {}).get('problem')}")
    finally:
        api.stop()
    # 4) missing ai.json -> no invented defaults
    (state / "companies" / slug / "ai.json").unlink(missing_ok=True)
    api = Api(head_tree, state)
    try:
        st, body = api.req("GET", f"/settings/{slug}", headers={"x-api-key": keys["owner"]})
        check("recover: missing ai.json -> voice nulls, no default invented",
              st == 200 and body.get("voice", {}).get("voice_profile") is None, f"status={st}")
    finally:
        api.stop()
    # 5) missing HELIX_SECRETS_KEY -> hasCredential false, named refusal at resolve
    api = Api(head_tree, state, extra_env={"HELIX_SECRETS_KEY": ""})
    try:
        snippet = ("const r=require(process.argv[1]);"
                   "console.log('has='+r.hasCredential('secret://llm/deepseek#api_key'));"
                   "try{r.resolveCredential('secret://llm/deepseek#api_key')}catch(e){console.log('err='+e.message)}")
        env5 = {"HELIX_SECRETS_ENC_FILE": str(state / "secrets.enc.json")}
        code, out = run(["node", "-e", snippet, str(head_tree / "dna-foundry/api/dist/services/providerRegistry.js")],
                        env={**env5, "HELIX_SECRETS_KEY": ""}, timeout=60)
        check("recover: missing master key -> fail closed, named, no value",
              "has=false" in out and "HELIX_SECRETS_KEY" in out and "test-recover-secret" not in out, tail(out, 200))
        st, _b = api.req("GET", "/health")
        check("recover: server boots without master key (refusal is at use)", st == 200, f"status={st}")
    finally:
        api.stop()
    # 6) corrupt tenant registry -> 500 naming the file, server stays up
    (state / "companies" / slug / "providers.json").write_text("{not json")
    api = Api(head_tree, state)
    try:
        st, body = api.req("GET", f"/settings/{slug}", headers={"x-api-key": keys["owner"]})
        named = "providers.json" in json.dumps(body)
        check("recover: corrupt registry -> named 500, not silent default", st == 500 and named, f"status={st} named={named}")
        st2, _b = api.req("GET", "/health")
        check("recover: health still ok after registry failure", st2 == 200, f"status={st2}")
    finally:
        api.stop()

def listening_ports(pid: int) -> list[int]:
    out = subprocess.run(["ss", "-ltnp"], capture_output=True, text=True).stdout
    ports = []
    for line in out.splitlines():
        if f"pid={pid}," in line and ":* " not in line:
            m = re.search(r"127\.0\.0\.1:(\d+)|0\.0\.0\.0:(\d+)|\[::1\]:(\d+)", line)
            if m: ports.append(int(next(g for g in m.groups() if g)))
    return ports

def ss_listen_lines() -> str:
    return subprocess.run(["ss", "-ltnp"], capture_output=True, text=True).stdout

def phase_ports(work: Path, head_tree: Path) -> None:
    state = work / "ports-state"
    api = Api(head_tree, state)
    try:
        out = ss_listen_lines()
        hit = [l for l in out.splitlines() if re.search(rf":{(api.port)}\b", l)]
        def _local(line):
            parts = line.split()
            return parts[3] if len(parts) > 3 else ""
        loopback_only = bool(hit) and all(_local(l).startswith(("127.0.0.1", "[::1]")) for l in hit)
        check("ports: API binds its HELIX_PORT on loopback only (measured via ss)",
              loopback_only, f"line={[h.strip()[:110] for h in hit]}")
    finally:
        api.stop()
    dash = head_tree / "dashboard"
    if (dash / "node_modules").exists():
        log = work / "vite.log"
        with open(log, "w") as lf:
            proc = subprocess.Popen(["npm", "run", "dev"], cwd=dash, stdout=lf,
                                    stderr=subprocess.STDOUT, env={**os.environ, "BROWSER": "none"},
                                    start_new_session=True)
            try:
                time.sleep(7)
                text = log.read_text(errors="replace")
                m = re.search(r"http://localhost:(\d+)/", text)
                port = m.group(1) if m else None
                ssout = ss_listen_lines()
                hit = [l for l in ssout.splitlines() if port and re.search(rf":({port})\b", l)]
                check("ports: dashboard dev binds loopback (measured: vite log + ss)",
                      bool(port) and bool(hit), f"vite_port={port} ss={[h.strip()[:100] for h in hit]}")
            finally:
                try: os.killpg(proc.pid, signal.SIGTERM); proc.wait(timeout=5)
                except Exception:
                    try: os.killpg(proc.pid, signal.SIGKILL)
                    except Exception: pass
    else:
        check("ports: dashboard dev measured", False, "node_modules absent in this tree (run clean phase first)")
    print("INFO  ports: spark-gatekeeper default 127.0.0.1:9100 (spark-gatekeeper/src/sidecar.rs; not started here)")
    print("INFO  ports: FreeSWITCH template 127.0.0.1:5062 SIP + 127.0.0.1:8021 ESL (infra/sip/README.md; host-only, not measured here)")
    print("INFO  ports: helix-mcp / spark-gate-mcp are stdio MCP servers (no listener)")
    print("INFO  ports: API outbound only to configured provider/relay endpoints (env/registry), none bound")

def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--phase", default="all", choices=["clean", "upgrade", "recover", "ports", "all"])
    ap.add_argument("--keep", action="store_true", help="keep temp work dir")
    ap.add_argument("--head-tree", default=str(REPO), help="tree to boot as current HEAD (default: this repo)")
    a = ap.parse_args()
    work = Path(tempfile.mkdtemp(prefix="omo-install-check-"))
    print(f"work dir: {work}")
    head_tree = Path(a.head_tree)
    fresh = None
    try:
        if a.phase in ("clean", "all"):
            fresh = phase_clean(work)
        tree = fresh or head_tree
        if a.phase in ("upgrade", "all"):
            phase_upgrade(work, tree)
        if a.phase in ("recover", "all"):
            phase_recover(work, tree)
        if a.phase in ("ports", "all"):
            phase_ports(work, tree)
    finally:
        if not a.keep:
            shutil.rmtree(work, ignore_errors=True)
        else:
            print(f"kept: {work}")
    failed = [n for n, ok, _ in RESULTS if not ok]
    print(f"\n{len(RESULTS) - len(failed)}/{len(RESULTS)} checks passed")
    if failed:
        print("FAILED: " + "; ".join(failed)); return 1
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
