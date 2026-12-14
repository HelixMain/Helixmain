"""Company backup / restore / health check (MASTER section 14).

Fixture companies are synthetic (no real secrets). The encrypted store is
written with the real encrypt-secrets envelope under a throwaway master
key; assertions check that values never appear in archives or reports.
"""
from __future__ import annotations
import hashlib, importlib.util, io, json, os, subprocess, sys, tarfile, tempfile, unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "infra"))
import company_backup as cb  # noqa: E402
import provider_registry as registry  # noqa: E402

spec = importlib.util.spec_from_file_location("encrypt_secrets", ROOT / "infra" / "encrypt-secrets.py")
es = importlib.util.module_from_spec(spec); spec.loader.exec_module(es)

KEY = "ab" * 32
WRONG_KEY = "cd" * 32
REF = "secret://llm/fixture#api_key"
PLAIN_SECRET = "fixture-plain-secret-value-for-backup-test"
APIKEY_LITERAL = "owner-literal-that-must-not-be-backed-up"


def load_crypto():
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
        return Ed25519PrivateKey, Encoding, PublicFormat
    except Exception:
        return None


def make_card(slug: str, name: str) -> dict:
    card = {
        "id": f"dna_{slug.replace('-', '_')}",
        "format": "business-card/0.2",
        "version": 1,
        "organizationId": slug,
        "organization_id": slug,
        "identity": {"name": name, "tagline": "Fixture", "phone": "+1 555 0100"},
        "voice": {"tone": ["warm"], "personality": "Plain-spoken fixture"},
        "offerings": [{"name": "Widget", "price": 10}],
        "operations": {"hours": "Mon-Fri 9-5", "channels": ["phone"]},
    }
    card["acting_hash"] = cb.acting_hash(card)
    card["hash"] = cb.card_hash(card)
    return card


def write_company_md(cdir: Path, slug: str, card: dict) -> None:
    (cdir / "CARD.md").write_text(
        "---\n"
        "format: business-card/0.2\n"
        f"id: {card['id']}\n"
        f"version: {card['version']}\n"
        f"hash: sha256:{card['hash']}\n"
        f"acting_hash: sha256:{card['acting_hash']}\n"
        f"organization_id: {slug}\n"
        "---\n\n"
        f"# {card['identity']['name']}\n")


def seed_company(root: Path, slug: str, name: str, *, ledger: bool = True) -> dict:
    cdir = root / slug
    cdir.mkdir(parents=True, exist_ok=True)
    card = make_card(slug, name)
    (cdir / "card.json").write_text(json.dumps(card, indent=2))
    write_company_md(cdir, slug, card)
    (cdir / "providers.json").write_text(json.dumps({
        "schema": "helix.provider-registry/1", "tenant": slug,
        "providers": {"llm": {"adapter": "openai-compat", "base_url": "https://example.invalid/v1",
                               "model": "fixture-model", "credential_ref": REF}}}))
    (cdir / "ai.json").write_text(json.dumps({
        "provider": "deepseek", "model": "fixture-model",
        "key_refs": {"deepseek": REF},
        "voice": {"voice_profile": "fixture-voice", "language": "en", "greeting": True, "channels": ["phone"]}}))
    (cdir / "api-keys.json").write_text(json.dumps({"owner": APIKEY_LITERAL}))
    bdir = cdir / "agent-bindings"; bdir.mkdir(exist_ok=True)
    (bdir / "bind_0123456789abcdef.json").write_text(json.dumps({
        "version": 1, "binding_id": "bind_0123456789abcdef", "company_id": slug,
        "agent_id": "agent-fixture", "runtime": "openbot", "role": "front-desk",
        "card_version": 1, "card_hash": card["hash"], "channels": ["messaging"],
        "status": "active", "created_at": "2026-12-14T00:00:00Z"}))
    if ledger:
        udir = cdir / "usage"; udir.mkdir(exist_ok=True)
        rows = [
            {"ts": "2026-12-01T00:00:00Z", "company_id": slug, "role": "llm", "provider": "fixture",
             "model": "fixture-model", "tokens_in": 100, "tokens_out": 50,
             "cost_usd": 0.5, "cost_status": "priced", "period": "2026-12"},
            {"ts": "2026-12-02T00:00:00Z", "company_id": slug, "role": "llm", "provider": "fixture",
             "model": "unpriced-model", "tokens_in": 10, "tokens_out": 5,
             "cost_usd": None, "cost_status": "unknown_price", "period": "2026-12"},
        ]
        (udir / "2026-12.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
        (udir / "refusals.jsonl").write_text(json.dumps(
            {"ts": "2026-12-03T00:00:00Z", "company_id": slug, "role": "llm",
             "code": "usage_limit_exceeded", "period": "2026-12"}) + "\n")
        budir = cdir / "call-budget"; budir.mkdir(exist_ok=True)
        (budir / "callerhash.json").write_text(json.dumps({"spentUsd": 0.25, "currency": "USD"}))
    return card


def signed_identity_record(slug: str, card: dict):
    crypto = load_crypto()
    if crypto is None:
        return None
    Ed25519PrivateKey, Encoding, PublicFormat = crypto
    priv = Ed25519PrivateKey.from_private_bytes(bytes(range(32)))
    pub = priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
    rec = {
        "schema": "helix.agent-identity-binding/1", "sid_id": "sid_fixture-agent",
        "card_id": card["id"], "card_hash": card["hash"], "acting_hash": card["acting_hash"],
        "pubkey": {"alg": "ed25519", "encoding": "hex", "value": pub},
        "signer_pubkey": {"alg": "ed25519", "encoding": "hex", "value": pub},
        "door": "telephone", "issued_at": 1797325200,
        "carrier": {"kind": "registry-file", "ref": f"/etc/helix/telephony/sid_cards/{slug}.json"},
    }
    rec["signature"] = priv.sign(cb._binding_canonical(rec)).hex()
    return rec


class CompanyBackupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="helix-backup-test-")
        self.base = Path(self.tmp.name)
        self.root = self.base / "companies"
        self.sid_dir = self.base / "sid_cards"; self.sid_dir.mkdir(parents=True)
        self.secrets = self.base / "secrets.enc.json"
        self.archive = self.base / "acme.tar.gz"
        self._saved = {k: os.environ.get(k) for k in (
            "HELIX_SECRETS_KEY", "HELIX_SECRETS_ENC_FILE", "HELIX_COMPANIES",
            "HELIX_COMPANIES_DIR", "HELIX_SID_CARDS_DIR", "HELIX_BINDING_SIGNER_PUBKEY")}
        os.environ["HELIX_SECRETS_KEY"] = KEY
        os.environ["HELIX_SECRETS_ENC_FILE"] = str(self.secrets)
        os.environ["HELIX_COMPANIES"] = str(self.root)
        os.environ["HELIX_COMPANIES_DIR"] = str(self.root)
        os.environ["HELIX_SID_CARDS_DIR"] = str(self.sid_dir)
        if load_crypto() is None:
            self.skipTest("cryptography not installed")
        es.write_encrypted({REF: PLAIN_SECRET}, self.secrets, es.master_key(KEY))
        self.card = seed_company(self.root, "acme-fixture", "Acme Fixture")
        self.card2 = seed_company(self.root, "beta-second", "Beta Second")
        rec = signed_identity_record("acme-fixture", self.card)
        (self.sid_dir / "acme-fixture.json").write_text(json.dumps([rec]))

    def tearDown(self):
        for k, v in self._saved.items():
            if v is None: os.environ.pop(k, None)
            else: os.environ[k] = v
        self.tmp.cleanup()

    def _backup(self, slug="acme-fixture"):
        return cb.make_backup([slug], self.root, self.archive,
                              secrets=self.secrets, sid_dir=self.sid_dir)

    def _tree_hashes(self, root: Path):
        return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
                for p in sorted(root.rglob("*")) if p.is_file()}

    def test_round_trip_backup_restore_verify(self):
        beta_before = self._tree_hashes(self.root / "beta-second")
        manifest = self._backup()
        self.assertEqual([c["slug"] for c in manifest["companies"]], ["acme-fixture"])
        self.assertTrue(manifest["secrets"]["present"])
        blob = self.archive.read_bytes()
        self.assertNotIn(PLAIN_SECRET.encode(), blob)
        self.assertNotIn(APIKEY_LITERAL.encode(), blob)
        self.assertNotIn(KEY.encode(), blob)
        target = self.base / "restored"
        result = cb.restore_archive(self.archive, target, company="acme-fixture")
        self.assertEqual(result["restored"], ["acme-fixture"])
        self.assertFalse((target / "beta-second").exists(), "second company must not be restored/unreadable from the first")
        report = result["reports"][0]
        self.assertEqual(report["card"]["hash"], self.card["hash"])
        self.assertEqual(report["card"]["acting_hash"], self.card["acting_hash"])
        self.assertEqual(report["bindings"]["signed_verified"], 1)
        periods = report["ledger"]["periods"]["2026-12"]
        self.assertEqual(periods["calls"], 2)
        self.assertEqual(periods["cost_usd_known"], 0.5)
        self.assertEqual(periods["unknown_price_calls"], 1)
        self.assertEqual(periods["tokens_in"], 110)
        self.assertEqual(report["registry"]["roles"]["llm"]["model"], "fixture-model")
        self.assertEqual(report["secrets"]["refs_present"], 1)
        # readable by the existing registry code path, value only in-process
        with cb._registry_env(target, target / "secrets.enc.json"):
            self.assertEqual(registry.lookup_ref(REF), PLAIN_SECRET)
            self.assertEqual(registry.resolve_role("llm", tenant="acme-fixture")["model"], "fixture-model")
        self.assertEqual(self._tree_hashes(self.root / "beta-second"), beta_before, "source second company untouched")
        self.assertNotIn(PLAIN_SECRET, json.dumps(result, default=str))
        self.assertFalse((target / "acme-fixture" / "api-keys.json").exists())

    def test_wrong_and_missing_key_refused_nothing_written(self):
        self._backup()
        target = self.base / "nope"
        os.environ["HELIX_SECRETS_KEY"] = WRONG_KEY
        with self.assertRaises(cb.BackupError) as cm:
            cb.restore_archive(self.archive, target, company="acme-fixture")
        self.assertEqual(cm.exception.code, "SECRETS_KEY_INVALID")
        self.assertFalse((target / "acme-fixture").exists())
        os.environ.pop("HELIX_SECRETS_KEY", None)
        with self.assertRaises(cb.BackupError) as cm:
            cb.restore_archive(self.archive, target, company="acme-fixture")
        self.assertEqual(cm.exception.code, "SECRETS_KEY_MISSING")
        self.assertFalse((target / "acme-fixture").exists())
        # no plaintext/new key material anywhere under the would-be target parent state dir
        for p in self.base.rglob("*"):
            if p.is_file() and "restored" in str(p):
                self.fail(f"restore wrote {p} despite key refusal")

    def _rebuild_tar(self, mutate) -> Path:
        _m, raw = cb.read_archive(self.archive)
        members = [(n, mutate(n, d)) for n, d in raw.items()]
        members = [(n, d) for n, d in members if d is not None]
        out = self.base / "mutated.tar.gz"
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for name, data in members:
                info = tarfile.TarInfo(name); info.size = len(data); info.mtime = 0
                tf.addfile(info, io.BytesIO(data))
        out.write_bytes(buf.getvalue())
        return out

    def test_missing_required_member_and_corrupt_and_tampered(self):
        self._backup()
        missing = self._rebuild_tar(lambda n, d: None if n.endswith("/card.json") else d)
        with self.assertRaises(cb.BackupError) as cm:
            cb.restore_archive(missing, self.base / "t1", company="acme-fixture")
        self.assertEqual(cm.exception.code, "BACKUP_MEMBER_MISSING")
        tampered = self._rebuild_tar(lambda n, d: (b"X" + d[1:]) if n.endswith("/providers.json") else d)
        with self.assertRaises(cb.BackupError) as cm:
            cb.restore_archive(tampered, self.base / "t2", company="acme-fixture")
        self.assertEqual(cm.exception.code, "BACKUP_HASH_MISMATCH")
        trunc = self.base / "trunc.tar.gz"
        trunc.write_bytes(self.archive.read_bytes()[:40])
        with self.assertRaises(cb.BackupError) as cm:
            cb.restore_archive(trunc, self.base / "t3", company="acme-fixture")
        self.assertEqual(cm.exception.code, "BACKUP_CORRUPT")
        for t in ("t1", "t2", "t3"):
            self.assertFalse((self.base / t / "acme-fixture").exists())

    def test_wrong_company_and_nonempty_target(self):
        self._backup()
        with self.assertRaises(cb.BackupError) as cm:
            cb.restore_archive(self.archive, self.base / "t", company="beta-second")
        self.assertEqual(cm.exception.code, "BACKUP_COMPANY_MISMATCH")
        target = self.base / "restored"
        cb.restore_archive(self.archive, target, company="acme-fixture")
        other = target / "other-co"; other.mkdir(parents=True)
        (other / "keep.txt").write_text("keep-me")
        (target / "acme-fixture" / "card.json").write_text("{}")
        with self.assertRaises(cb.BackupError) as cm:
            cb.restore_archive(self.archive, target, company="acme-fixture")
        self.assertEqual(cm.exception.code, "RESTORE_TARGET_NONEMPTY")
        result = cb.restore_archive(self.archive, target, company="acme-fixture", overwrite=True)
        self.assertEqual(result["restored"], ["acme-fixture"])
        self.assertEqual((other / "keep.txt").read_text(), "keep-me", "overwrite must not touch another company")
        restored_card = json.loads((target / "acme-fixture" / "card.json").read_text())
        self.assertEqual(restored_card["hash"], self.card["hash"])

    def test_backup_refuses_literal_secret(self):
        ai = self.root / "acme-fixture" / "ai.json"
        doc = json.loads(ai.read_text()); doc["api_key"] = "literal-backup-test-value"
        ai.write_text(json.dumps(doc))
        with self.assertRaises(cb.BackupError) as cm:
            self._backup()
        self.assertEqual(cm.exception.code, "BACKUP_PLAINTEXT_SECRET")
        self.assertFalse(self.archive.exists())

    def test_all_companies_and_single_company_restore(self):
        all_archive = self.base / "all.tar.gz"
        cb.make_backup(["acme-fixture", "beta-second"], self.root, all_archive,
                       secrets=self.secrets, sid_dir=self.sid_dir)
        target = self.base / "only-beta"
        result = cb.restore_archive(all_archive, target, company="beta-second")
        self.assertEqual(result["restored"], ["beta-second"])
        self.assertTrue((target / "beta-second" / "card.json").is_file())
        self.assertFalse((target / "acme-fixture").exists())
        target2 = self.base / "both"
        result2 = cb.restore_archive(all_archive, target2)
        self.assertEqual(sorted(result2["restored"]), ["acme-fixture", "beta-second"])

    def test_cli_wrappers_round_trip(self):
        env = {**os.environ}
        r = subprocess.run([sys.executable, str(ROOT / "infra" / "backup-company.py"),
                            "--company", "acme-fixture", "--out", str(self.archive),
                            "--companies-dir", str(self.root), "--secrets-file", str(self.secrets),
                            "--sid-cards-dir", str(self.sid_dir)],
                           capture_output=True, text=True, env=env, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr)
        target = self.base / "cli-restored"; bindings = self.base / "sid-out"
        r = subprocess.run([sys.executable, str(ROOT / "infra" / "restore-company.py"),
                            "--archive", str(self.archive), "--target-root", str(target),
                            "--company", "acme-fixture", "--bindings-dir", str(bindings)],
                           capture_output=True, text=True, env=env, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue((target / "acme-fixture" / "CARD.md").is_file())
        self.assertTrue((bindings / "acme-fixture.json").is_file())
        self.assertNotIn(PLAIN_SECRET, r.stdout)
        r = subprocess.run([sys.executable, str(ROOT / "infra" / "health-check.py"),
                            "--company", "acme-fixture", "--companies-dir", str(self.root),
                            "--secrets-file", str(self.secrets), "--format", "text"],
                           capture_output=True, text=True, env=env, timeout=120)
        self.assertEqual(r.returncode, 0, r.stderr + r.stdout)
        self.assertIn("overall=ok", r.stdout.strip().splitlines()[-1])
        self.assertNotIn(PLAIN_SECRET, r.stdout)


class HealthCheckTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="helix-health-test-")
        self.base = Path(self.tmp.name)
        self.root = self.base / "companies"
        self.secrets = self.base / "secrets.enc.json"
        self._saved = {k: os.environ.get(k) for k in (
            "HELIX_SECRETS_KEY", "HELIX_SECRETS_ENC_FILE", "HELIX_COMPANIES", "HELIX_COMPANIES_DIR")}
        os.environ["HELIX_SECRETS_KEY"] = KEY
        os.environ["HELIX_SECRETS_ENC_FILE"] = str(self.secrets)
        os.environ["HELIX_COMPANIES"] = str(self.root)
        os.environ["HELIX_COMPANIES_DIR"] = str(self.root)
        if load_crypto() is None:
            self.skipTest("cryptography not installed")
        es.write_encrypted({REF: PLAIN_SECRET}, self.secrets, es.master_key(KEY))
        self.card = seed_company(self.root, "acme-fixture", "Acme Fixture")
        self.hc_spec = importlib.util.spec_from_file_location("health_check", ROOT / "infra" / "health-check.py")
        self.hc = importlib.util.module_from_spec(self.hc_spec); self.hc_spec.loader.exec_module(self.hc)

    def tearDown(self):
        for k, v in self._saved.items():
            if v is None: os.environ.pop(k, None)
            else: os.environ[k] = v
        self.tmp.cleanup()

    def test_all_ok_exit0(self):
        report = self.hc.run(["acme-fixture"], self.root, self.secrets, 1)
        self.assertEqual(report["overall"], "ok", report)
        self.assertEqual(report["counts"]["fail"], 0)
        self.assertEqual(report["counts"]["skip"], 0)
        self.assertNotIn(PLAIN_SECRET, json.dumps(report))

    def test_skip_is_incomplete_exit3_not_pass(self):
        seed_company(self.root, "gamma-no-ledger", "Gamma", ledger=False)
        report = self.hc.run(["gamma-no-ledger"], self.root, self.secrets, 1)
        self.assertEqual(report["overall"], "incomplete")
        self.assertGreater(report["counts"]["skip"], 0)
        rc = self.hc.main(["--company", "gamma-no-ledger", "--companies-dir", str(self.root),
                           "--secrets-file", str(self.secrets), "--min-free-mb", "1", "--format", "text"])
        self.assertEqual(rc, 3)

    def test_fail_cases_exit1(self):
        # tampered card
        p = self.root / "acme-fixture" / "card.json"
        doc = json.loads(p.read_text()); doc["identity"]["name"] = "Tampered"
        p.write_text(json.dumps(doc))
        report = self.hc.run(["acme-fixture"], self.root, self.secrets, 1)
        codes = {i["code"] for i in report["items"]}
        self.assertIn("CARD_HASH_MISMATCH", codes)
        self.assertEqual(report["overall"], "fail")
        # missing secrets key
        seed_company(self.root, "acme-fixture", "Acme Fixture")
        os.environ.pop("HELIX_SECRETS_KEY", None)
        report = self.hc.run(["acme-fixture"], self.root, self.secrets, 1)
        codes = {i["code"] for i in report["items"]}
        self.assertIn("SECRETS_KEY_MISSING", codes)
        os.environ["HELIX_SECRETS_KEY"] = KEY
        # disk headroom impossible minimum
        report = self.hc.run(["acme-fixture"], self.root, self.secrets, 10 ** 9)
        disk = [i for i in report["items"] if i["item"] == "disk_headroom"][0]
        self.assertEqual((disk["status"], disk["code"]), ("fail", "DISK_LOW_HEADROOM"))
        rc = self.hc.main(["--company", "acme-fixture", "--companies-dir", str(self.root),
                           "--secrets-file", str(self.secrets), "--min-free-mb", str(10 ** 9)])
        self.assertEqual(rc, 1)


if __name__ == "__main__":
    unittest.main()
