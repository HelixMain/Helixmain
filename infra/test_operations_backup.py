"""Full-state backup extension, layout migration, platform health (§14).

Covers what the per-company suite (test_company_backup.py) does not:
platform members (accounts, audit segments, settings, metering file,
registry) in an allow-list archive with literal-credential files
excluded by name; layout_version refusal codes; legacy layout-1
migration; hash-mismatch refused BEFORE anything is written; platform
health items (API/gatekeeper reachable, audit chain) tri-state.
"""
from __future__ import annotations
import hashlib, importlib.util, io, json, os, subprocess, sys, tarfile, tempfile, threading, unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "infra"))
import company_backup as cb  # noqa: E402
from test_company_backup import KEY, REF, PLAIN_SECRET, seed_company, load_crypto  # noqa: E402

spec = importlib.util.spec_from_file_location("encrypt_secrets", ROOT / "infra" / "encrypt-secrets.py")
es = importlib.util.module_from_spec(spec); spec.loader.exec_module(es)
hc_spec = importlib.util.spec_from_file_location("health_check", ROOT / "infra" / "health-check.py")
hc = importlib.util.module_from_spec(hc_spec); hc_spec.loader.exec_module(hc)


def audit_entry(seq, prev, reason="ok"):
    body = {"seq": seq, "id": f"aud_{seq:032d}", "ts": "2026-12-14T00:00:00Z",
            "actor": {"tenant": "acme-fixture", "level": "owner", "via": "key",
                      "tokenId": None, "fingerprint": "fp123"},
            "action": "auth", "decision": "granted", "reason": reason,
            "scope": None, "route": "/usage/x", "receiptId": f"aud_{seq:032d}", "prevHash": prev}
    body["hash"] = hashlib.sha256((prev + json.dumps(body, separators=(",", ":"), ensure_ascii=False)).encode()).hexdigest()
    return body


class FullStateBackupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="helix-full-backup-")
        self.base = Path(self.tmp.name)
        self.root = self.base / "companies"
        self.sid_dir = self.base / "sid_cards"; self.sid_dir.mkdir(parents=True)
        self.secrets = self.base / "secrets.enc.json"
        self._saved = {k: os.environ.get(k) for k in ("HELIX_SECRETS_KEY", "HELIX_ENVIRONMENT")}
        os.environ["HELIX_SECRETS_KEY"] = KEY
        os.environ.pop("HELIX_ENVIRONMENT", None)
        if load_crypto() is None:
            self.skipTest("cryptography not installed")
        es.write_encrypted({REF: PLAIN_SECRET}, self.secrets, es.master_key(KEY))
        seed_company(self.root, "acme-fixture", "Acme Fixture")
        # platform fixture state
        self.accounts = self.base / "accounts"; self.accounts.mkdir()
        (self.accounts / "acme-fixture.json").write_text(json.dumps(
            {"company": "acme-fixture", "credentials": [{"id": "cred1", "public_key": "pubkeyhex"}]}))
        self.audit = self.base / "audit.jsonl"
        e1 = audit_entry(1, "0" * 64); e2 = audit_entry(2, e1["hash"])
        self.audit.write_text(json.dumps(e1) + "\n" + json.dumps(e2) + "\n")
        (self.base / "audit.jsonl.1").write_text(json.dumps(audit_entry(1, "0" * 64, "old")) + "\n")  # rotated segment (chain below is separate fixture use)
        self.settings = self.base / "settings.json"
        self.settings.write_text(json.dumps({"provider": "deepseek", "key_refs": {"deepseek": REF}}))
        self.metering = self.base / "metering" / "accounts.json"
        self.metering.parent.mkdir(parents=True)
        self.metering.write_text(json.dumps({"acme-fixture": {"balance": 42, "tier": "free"}}))
        self.registry = self.base / "provider-registry.json"
        self.registry.write_text(json.dumps({"schema": "helix.provider-registry/1", "providers": {}}))
        self.platform_kwargs = {"accounts_dir": self.accounts, "audit_path": self.audit,
                                "settings_file": self.settings, "metering_file": self.metering,
                                "registry_file": self.registry}
        self.archive = self.base / "full.tar.gz"

    def tearDown(self):
        for k, v in self._saved.items():
            if v is None: os.environ.pop(k, None)
            else: os.environ[k] = v
        self.tmp.cleanup()

    def _backup(self):
        return cb.make_backup(["acme-fixture"], self.root, self.archive,
                              secrets=self.secrets, sid_dir=self.sid_dir,
                              platform=self.platform_kwargs)

    def _rebuild(self, transform):
        with tarfile.open(self.archive, "r:gz") as tf:
            members = [(m.name, tf.extractfile(m).read()) for m in tf.getmembers() if m.isfile()]
        out = self.base / "rebuilt.tar.gz"
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for name, data in members:
                data2 = transform(name, data)
                if data2 is None:
                    continue
                info = tarfile.TarInfo(name); info.size = len(data2); info.mtime = 0
                tf.addfile(info, io.BytesIO(data2))
        out.write_bytes(buf.getvalue())
        return out

    def test_platform_members_archived_and_restored(self):
        manifest = self._backup()
        self.assertEqual(manifest["layout_version"], 2)
        names = [m["path"] for m in manifest["platform"]["members"]]
        for want in ("accounts/acme-fixture.json", "audit/audit.jsonl", "audit/audit.jsonl.1",
                     "settings.json", "metering-accounts.json", "provider-registry.json"):
            self.assertIn(want, names)
        excluded = {e["path"] for e in manifest["platform"]["excluded"]}
        self.assertTrue({"operator-keys", "session-secret", "master-key"} <= excluded)
        target = self.base / "restored-companies"
        plat = self.base / "restored-platform"
        result = cb.restore_archive(self.archive, target, company="acme-fixture", platform_dir=plat)
        self.assertIn("settings.json", result["platform"]["restored"])
        self.assertEqual(json.loads((plat / "metering-accounts.json").read_text())["acme-fixture"]["balance"], 42)
        self.assertTrue((plat / "audit" / "audit.jsonl").is_file())
        self.assertTrue((plat / "audit" / "audit.jsonl.1").is_file())
        self.assertEqual(os.stat(plat / "settings.json").st_mode & 0o777, 0o600)
        self.assertNotIn(PLAIN_SECRET, json.dumps(result, default=str))

    def test_settings_with_literal_secret_excluded_by_name_not_archived(self):
        self.settings.write_text(json.dumps({"provider": "x", "api_key": PLAIN_SECRET}))
        manifest = self._backup()
        names = [m["path"] for m in manifest["platform"]["members"]]
        self.assertNotIn("settings.json", names)
        reasons = {(e["path"], e["reason"]) for e in manifest["platform"]["excluded"]}
        self.assertIn(("settings.json", "literal_secret_refused"), reasons)
        target = self.base / "r2"; plat = self.base / "p2"
        result = cb.restore_archive(self.archive, target, company="acme-fixture", platform_dir=plat)
        self.assertIn(("settings.json", "literal_secret_refused"),
                      {(e["path"], e["reason"]) for e in result["platform"]["excluded"]})

    def test_tampered_platform_member_refused_before_any_write(self):
        self._backup()
        tampered = self._rebuild(lambda n, d: (d + b" ") if n == "settings.json" else d)
        plat = self.base / "p3"; target = self.base / "t3"
        with self.assertRaises(cb.BackupError) as cm:
            cb.restore_archive(tampered, target, company="acme-fixture", platform_dir=plat)
        self.assertEqual(cm.exception.code, "BACKUP_HASH_MISMATCH")
        self.assertFalse(plat.exists()); self.assertFalse(target.exists())

    def test_unknown_and_future_layouts_refused_by_name(self):
        self._backup()
        def bump(version):
            def go(name, data):
                if name == "manifest.json":
                    doc = json.loads(data); doc["layout_version"] = version
                    return json.dumps(doc, indent=2, sort_keys=True).encode()
                return data
            return go
        future = self._rebuild(bump(99))
        with self.assertRaises(cb.BackupError) as cm:
            cb.read_archive(future)
        self.assertEqual(cm.exception.code, "BACKUP_VERSION_UNSUPPORTED")
        weird = self._rebuild(bump("banana"))
        with self.assertRaises(cb.BackupError) as cm:
            cb.read_archive(weird)
        self.assertEqual(cm.exception.code, "BACKUP_LAYOUT_UNKNOWN")

    def test_legacy_layout1_migrates_and_restores(self):
        self._backup()
        def to_legacy(name, data):
            if name.startswith(("accounts/", "audit/", "settings.json", "metering-accounts.json", "provider-registry.json")):
                return None
            if name == "manifest.json":
                doc = json.loads(data)
                doc.pop("layout_version", None); doc.pop("platform", None)
                return json.dumps(doc, indent=2, sort_keys=True).encode()
            return data
        legacy = self._rebuild(to_legacy)
        manifest, _ = cb.read_archive(legacy)  # layout 1 accepted by absence
        self.assertNotIn("layout_version", manifest)
        migrated = self.base / "migrated.tar.gz"
        report = cb.migrate_archive(legacy, migrated)
        self.assertEqual(report["migrated_from_layout"], 1)
        self.assertEqual(report["layout_version"], 2)
        manifest2, _ = cb.read_archive(migrated)
        self.assertEqual(manifest2["layout_version"], 2)
        cb.restore_archive(migrated, self.base / "r4", company="acme-fixture")
        self.assertTrue((self.base / "r4" / "acme-fixture" / "card.json").is_file())
        with self.assertRaises(cb.BackupError) as cm:
            cb.migrate_archive(migrated, self.base / "again.tar.gz")
        self.assertEqual(cm.exception.code, "BACKUP_ALREADY_CURRENT")


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b"{}")
    def log_message(self, *a):
        pass


class PlatformHealthTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="helix-platform-health-")
        self.base = Path(self.tmp.name)
        self._saved = {k: os.environ.get(k) for k in
                       ("HELIX_HEALTH_API_URL", "HELIX_HEALTH_GATEKEEPER_URL", "HELIX_AUDIT_PATH", "HELIX_ENVIRONMENT")}
        self.server = HTTPServer(("127.0.0.1", 0), _Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        for k, v in self._saved.items():
            if v is None: os.environ.pop(k, None)
            else: os.environ[k] = v
        self.tmp.cleanup()

    def _items(self):
        os.environ["HELIX_HEALTH_API_URL"] = f"http://127.0.0.1:{self.port}/health"
        os.environ["HELIX_HEALTH_GATEKEEPER_URL"] = f"http://127.0.0.1:{self.port}/held"
        audit = self.base / "audit.jsonl"
        os.environ["HELIX_AUDIT_PATH"] = str(audit)
        e1 = audit_entry(1, "0" * 64); e2 = audit_entry(2, e1["hash"])
        audit.write_text(json.dumps(e1) + "\n" + json.dumps(e2) + "\n")
        return {i["item"]: i for i in hc.platform_items()}

    def test_reachable_services_and_good_chain_are_ok(self):
        items = self._items()
        self.assertEqual(items["api_reachable"]["status"], "ok")
        self.assertEqual(items["gatekeeper_reachable"]["status"], "ok")
        self.assertEqual(items["audit_ledger_chain"]["status"], "ok")

    def test_broken_chain_fails_named(self):
        items = self._items()
        audit = Path(os.environ["HELIX_AUDIT_PATH"])
        lines = audit.read_text().splitlines()
        doc = json.loads(lines[1]); doc["reason"] = "tampered"
        lines[1] = json.dumps(doc)
        audit.write_text("\n".join(lines) + "\n")
        item = [i for i in hc.platform_items() if i["item"] == "audit_ledger_chain"][0]
        self.assertEqual(item["status"], "fail"); self.assertEqual(item["code"], "AUDIT_CHAIN_BROKEN")

    def test_unreachable_is_skip_in_dev_but_fail_in_prod(self):
        os.environ["HELIX_HEALTH_API_URL"] = "http://127.0.0.1:1/health"
        os.environ["HELIX_HEALTH_GATEKEEPER_URL"] = "http://127.0.0.1:1/held"
        os.environ["HELIX_AUDIT_PATH"] = str(self.base / "absent.jsonl")
        os.environ.pop("HELIX_ENVIRONMENT", None)
        items = {i["item"]: i for i in hc.platform_items()}
        self.assertEqual(items["api_reachable"]["status"], "skip")
        self.assertEqual(items["audit_ledger_chain"]["code"], "AUDIT_ABSENT")
        os.environ["HELIX_ENVIRONMENT"] = "prod"
        items = {i["item"]: i for i in hc.platform_items()}
        self.assertEqual((items["api_reachable"]["status"], items["api_reachable"]["code"]),
                         ("fail", "API_UNREACHABLE"))


if __name__ == "__main__":
    unittest.main()
