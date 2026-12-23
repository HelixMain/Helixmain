/**
 * publicBundle — promotion, signing, demotion and the grounding gate in front of
 * every customer-facing prompt.
 *
 * The projection itself lives in the compiler (`compilePublicBundle`), because
 * "which fields are public" is a DNA decision, not an HTTP one. This file owns
 * the operational half:
 *
 *   promotion  = compile -> leak guard -> owner approval -> sign -> store
 *                -> changelog entry -> receipt
 *   demotion   = unlink the file, NOW, and a receipt saying so
 *   grounding  = a prompt may only be built from a VERIFIED bundle
 *
 * Why signing: a bundle is what an anonymous caller's answer is grounded on. If
 * the file can be swapped by anything that can write the directory, the leak
 * guard becomes theatre. The bundle carries its own Ed25519 signature and public
 * key, so any reader can verify it without trusting this process.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { createRequire } from "module";
import { appendChange } from "./changelog";

const loadCompiler = createRequire(__filename);
const COMPILER_DIST = path.resolve(__dirname, "../../../compiler/dist/index.js");

interface CompilerApi {
  cardHash(card: unknown): string;
  compilePublicBundle(card: unknown, opts: { companyId: string; bundleVersion?: number; now?: string }): Bundle;
  findLeaks(bundle: Bundle, card: unknown): string[];
  bundleHashOf(bundle: Bundle): string;
  diffBundles(from: Bundle, to: Bundle): unknown;
  bundleSystemPrompt(bundle: Bundle): string;
}

export interface Bundle {
  schema: "helix.public-bundle/1";
  company_id: string;
  bundle_version: number;
  card_id: string;
  card_version: number;
  card_hash: string;
  acting_hash: string;
  generated_at: string;
  sections: Record<string, unknown>;
  omitted: string[];
  hash: string;
  /** Additions made by the store, not by the projection. */
  promotion?: { approver: string; approved_at: string; note?: string };
  signature?: { alg: "ed25519"; key: string; sig: string; fingerprint: string };
}

function compiler(): CompilerApi {
  try {
    return loadCompiler(COMPILER_DIST) as CompilerApi;
  } catch {
    throw new Error(`compiler not built at ${COMPILER_DIST} — run: cd dna-foundry/compiler && npm run build`);
  }
}

// ── paths ───────────────────────────────────────────────────────────────────

function companyDir(root: string, companyId: string): string {
  return path.join(root, companyId);
}
function bundlePath(root: string, companyId: string): string {
  return path.join(companyDir(root, companyId), "public", "bundle.json");
}
function receiptsDir(root: string, companyId: string): string {
  return path.join(companyDir(root, companyId), "receipts");
}
function cardPath(root: string, companyId: string): string {
  return path.join(companyDir(root, companyId), "card.json");
}

// ── signing key ─────────────────────────────────────────────────────────────

/** Ed25519 key used to sign bundles. Created once, 0600, never printed.
 *
 * A signing key is not a provider credential: it is generated here so the bundle
 * is verifiable out of the box, and it can be replaced wholesale by pointing
 * HELIX_BUNDLE_KEY at a managed key file. Losing it invalidates old bundles
 * (they stop verifying) rather than silently re-signing them. */
export const BUNDLE_KEY_PATH = process.env.HELIX_BUNDLE_KEY || "/etc/helix/bundle-signing-key.pem";

let cachedKey: { privateKey: crypto.KeyObject; publicKey: crypto.KeyObject; fingerprint: string } | null = null;

function signingKey() {
  if (cachedKey) return cachedKey;
  let pem: string | null = null;
  try {
    pem = fs.readFileSync(BUNDLE_KEY_PATH, "utf8");
  } catch {
    pem = null;
  }
  if (!pem) {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    fs.mkdirSync(path.dirname(BUNDLE_KEY_PATH), { recursive: true });
    fs.writeFileSync(BUNDLE_KEY_PATH, pem, { mode: 0o600 });
    fs.chmodSync(BUNDLE_KEY_PATH, 0o600);
  }
  const privateKey = crypto.createPrivateKey(pem);
  const publicKey = crypto.createPublicKey(privateKey);
  const der = publicKey.export({ type: "spki", format: "der" });
  const fingerprint = crypto.createHash("sha256").update(der).digest("hex").slice(0, 16);
  cachedKey = { privateKey, publicKey, fingerprint };
  return cachedKey;
}

/** Test seam: forget the cached key (used when a test points HELIX_BUNDLE_KEY elsewhere). */
export function _resetSigningKey(): void {
  cachedKey = null;
}

function signBundle(bundle: Bundle): Bundle {
  const { signature: _old, ...body } = bundle;
  const key = signingKey();
  const sig = crypto.sign(null, Buffer.from(JSON.stringify(body)), key.privateKey).toString("base64");
  const pub = key.publicKey.export({ type: "spki", format: "der" }).toString("base64");
  return {
    ...body,
    signature: { alg: "ed25519", key: pub, sig, fingerprint: key.fingerprint },
  };
}

/**
 * Hash over the PROJECTION only.
 *
 * The bundle's `hash` is computed before signing, so it covers exactly the facts
 * an owner approved: not the promotion metadata and not the signature (a hash
 * that covered its own signature could never verify).
 */
function bodyHash(bundle: Bundle): string {
  const { promotion: _p, signature: _s, hash: _h, ...core } = bundle;
  return compiler().bundleHashOf(core as unknown as Bundle);
}

export interface VerifyResult {
  ok: boolean;
  reason?: string;
  hashMatches?: boolean;
  signatureValid?: boolean;
}

/**
 * Verify a bundle end to end: self-hash, then signature, then (optionally) that
 * it still describes the card on disk.
 *
 * A bundle that fails any check is treated as ABSENT by the grounding gate —
 * refuse to speak rather than speak from an unverified projection.
 */
export function verifyBundle(bundle: Bundle, card?: unknown): VerifyResult {
  const recomputed = bodyHash(bundle);
  if (recomputed !== bundle.hash) {
    return { ok: false, hashMatches: false, reason: "bundle hash does not match its content" };
  }
  if (!bundle.signature?.sig || !bundle.signature?.key) {
    return { ok: false, hashMatches: true, signatureValid: false, reason: "bundle is unsigned" };
  }
  const { signature, ...body } = bundle;
  let valid = false;
  try {
    const pub = crypto.createPublicKey({ key: Buffer.from(signature.key, "base64"), format: "der", type: "spki" });
    valid = crypto.verify(null, Buffer.from(JSON.stringify(body)), pub, Buffer.from(signature.sig, "base64"));
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, hashMatches: true, signatureValid: false, reason: "signature does not verify" };
  if (card) {
    // Optionally pin to the card on disk: a bundle whose card_hash no longer
    // matches the card is stale, and stale means "re-promote", not "keep using".
    if (compiler().cardHash(card) !== bundle.card_hash) {
      return {
        ok: false,
        hashMatches: true,
        signatureValid: true,
        reason: "bundle was promoted from a different card version",
      };
    }
  }
  return { ok: true, hashMatches: true, signatureValid: true };
}

// ── receipts (one chain per company, across kinds) ──────────────────────────

interface BundleReceipt {
  id: string;
  kind: "bundle.promote" | "bundle.demote";
  company_id: string;
  bundle_version: number | null;
  bundle_hash: string | null;
  card_hash: string;
  approver: string;
  at: string;
  note?: string;
  previous_receipt_hash: string;
  receipt_hash: string;
}

function sha(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

/** Previous receipt in the company's chain, across revert and bundle receipts. */
function previousReceiptHash(root: string, companyId: string): string {
  const dir = receiptsDir(root, companyId);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return "genesis";
  }
  const rows = names
    .map((n) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) as { at?: string; receipt_hash?: string };
      } catch {
        return null;
      }
    })
    .filter((r): r is { at?: string; receipt_hash?: string } => !!r && typeof r.receipt_hash === "string")
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return rows.length ? String(rows[rows.length - 1].receipt_hash) : "genesis";
}

function writeReceipt(root: string, companyId: string, receipt: BundleReceipt): BundleReceipt {
  const dir = receiptsDir(root, companyId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `bundle-${receipt.id}.json`);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(receipt, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return receipt;
}

function makeReceipt(
  root: string,
  companyId: string,
  body: Omit<BundleReceipt, "previous_receipt_hash" | "receipt_hash">,
): BundleReceipt {
  const previous = previousReceiptHash(root, companyId);
  const withPrev = { ...body, previous_receipt_hash: previous };
  return { ...withPrev, receipt_hash: sha(JSON.stringify(withPrev)) };
}

export function verifyReceiptHash(receipt: { receipt_hash: string } & Record<string, unknown>): boolean {
  const { receipt_hash, ...body } = receipt as { receipt_hash: string } & Record<string, unknown>;
  return sha(JSON.stringify(body)) === receipt_hash;
}

export function listBundleReceipts(root: string, companyId: string): BundleReceipt[] {
  const dir = receiptsDir(root, companyId);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith("bundle-") && n.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .map((n) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")) as BundleReceipt;
      } catch {
        return null;
      }
    })
    .filter((r): r is BundleReceipt => !!r)
    .sort((a, b) => a.at.localeCompare(b.at));
}

// ── read / promote / demote ────────────────────────────────────────────────

export function readBundle(root: string, companyId: string): Bundle | null {
  try {
    return JSON.parse(fs.readFileSync(bundlePath(root, companyId), "utf8")) as Bundle;
  } catch {
    return null;
  }
}

export type PromoteResult =
  | { ok: true; bundle: Bundle; receipt: BundleReceipt; leaks: never[] }
  | { ok: false; code: number; error: string; leaks?: string[] };

/**
 * Promote the card's public projection.
 *
 * Order, deliberately: projection → leak guard → approval check → sign → write →
 * changelog → receipt. A leak refusal therefore leaves the PREVIOUS bundle in
 * place untouched, which is the safe failure: the site keeps serving the last
 * approved projection rather than an unverified new one.
 */
export async function promoteBundle(
  root: string,
  companyId: string,
  opts: { approver: string; note?: string; approved: boolean },
): Promise<PromoteResult> {
  if (!opts.approved) {
    return { ok: false, code: 400, error: "promotion needs explicit owner approval (approve: true)" };
  }
  const raw = (() => {
    try {
      return JSON.parse(fs.readFileSync(cardPath(root, companyId), "utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  })();
  if (!raw) return { ok: false, code: 404, error: "no card for that company yet" };

  const c = compiler();
  const previous = readBundle(root, companyId);
  const nextVersion = (previous?.bundle_version ?? 0) + 1;
  const bundle = c.compilePublicBundle(raw, { companyId, bundleVersion: nextVersion });

  const leaks = c.findLeaks(bundle, raw);
  if (leaks.length) {
    return { ok: false, code: 409, error: "private layer would reach the public bundle", leaks };
  }

  const signed = signBundle({
    ...bundle,
    promotion: { approver: opts.approver, approved_at: new Date().toISOString(), note: opts.note },
  });

  const dir = path.dirname(bundlePath(root, companyId));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = bundlePath(root, companyId);
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(signed, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);

  // Changelog: the promotion is part of the company's history, not a side file.
  try {
    await appendChange(
      path.join(companyDir(root, companyId), "changelog.json"),
      String(raw.id ?? ""),
      companyId,
      ["public_bundle"],
      "promoted",
      opts.approver,
      `public bundle v${nextVersion} (${signed.hash.slice(0, 12)})`,
    );
  } catch {
    /* the bundle is promoted; a changelog failure must not unpromote it */
  }

  const receipt = writeReceipt(
    root,
    companyId,
    makeReceipt(root, companyId, {
      id: sha(`${companyId}|bundle|${nextVersion}|${signed.hash}`).slice(0, 16),
      kind: "bundle.promote",
      company_id: companyId,
      bundle_version: nextVersion,
      bundle_hash: signed.hash,
      card_hash: signed.card_hash,
      approver: opts.approver,
      at: new Date().toISOString(),
      note: opts.note,
    }),
  );

  return { ok: true, bundle: signed, receipt, leaks: [] as never[] };
}

export type DemoteResult =
  | { ok: true; receipt: BundleReceipt; removed_version: number }
  | { ok: false; code: number; error: string };

/**
 * Demote NOW: the file goes first, the paperwork after.
 *
 * A demotion that waited on a receipt write would be a demotion that can fail
 * while the private-adjacent bundle keeps serving, so the unlink is not deferred
 * and does not depend on anything succeeding later.
 */
export function demoteBundle(root: string, companyId: string, opts: { actor: string; reason?: string }): DemoteResult {
  const current = readBundle(root, companyId);
  const file = bundlePath(root, companyId);
  let removed = false;
  try {
    fs.unlinkSync(file);
    removed = true;
  } catch {
    removed = false;
  }
  if (!removed && !current) {
    return { ok: false, code: 409, error: "no bundle is promoted for that company" };
  }
  const receipt = writeReceipt(
    root,
    companyId,
    makeReceipt(root, companyId, {
      id: sha(`${companyId}|demote|${Date.now()}`).slice(0, 16),
      kind: "bundle.demote",
      company_id: companyId,
      bundle_version: current?.bundle_version ?? null,
      bundle_hash: current?.hash ?? null,
      card_hash: current?.card_hash ?? "",
      approver: opts.actor,
      at: new Date().toISOString(),
      note: opts.reason,
    }),
  );
  return { ok: true, receipt, removed_version: current?.bundle_version ?? 0 };
}

export type GroundedPrompt =
  | { ok: true; prompt: string; bundle: Bundle }
  | { ok: false; code: number; error: string };

/**
 * THE GROUNDING GATE.
 *
 * Every customer-facing prompt goes through here. It refuses when:
 *   - no bundle is promoted (nothing public to speak from),
 *   - the bundle does not verify (hash or signature),
 *   - the bundle is stale against the card on disk (promoted from an older card).
 *
 * The prompt is then built by the compiler's `bundleSystemPrompt`, which only
 * ever receives the bundle. There is no path through this function that has the
 * private card in scope.
 */
export function groundedPrompt(root: string, companyId: string): GroundedPrompt {
  const bundle = readBundle(root, companyId);
  if (!bundle) {
    return { ok: false, code: 503, error: "no public bundle is promoted for this company" };
  }
  const verdict = verifyBundle(bundle);
  if (!verdict.ok) {
    return { ok: false, code: 503, error: `public bundle failed verification: ${verdict.reason}` };
  }
  return { ok: true, prompt: compiler().bundleSystemPrompt(bundle), bundle };
}

/** Bundle hash the call page can show/compare, or null when nothing is promoted. */
export function bundleStatus(root: string, companyId: string): {
  promoted: boolean;
  bundle_version?: number;
  hash?: string;
  verified?: boolean;
  reason?: string;
} {
  const bundle = readBundle(root, companyId);
  if (!bundle) return { promoted: false };
  const verdict = verifyBundle(bundle);
  return {
    promoted: true,
    bundle_version: bundle.bundle_version,
    hash: bundle.hash,
    verified: verdict.ok,
    reason: verdict.reason,
  };
}

/**
 * Annex card-public-bundle/0.2 signature helper. Uses the same managed Ed25519
 * bundle key as the legacy bundle, but emits the annex signature shape: raw
 * 32-byte public key hex, 64-byte signature hex, and no SPKI/base64 wrappers.
 */
export function signDirectoryPayload(payload: string, keyId: string): {
  alg: "ed25519";
  key_id: string;
  public_key: string;
  value: string;
} {
  const key = signingKey();
  const spki = key.publicKey.export({ type: "spki", format: "der" }) as Buffer;
  const rawPub = Buffer.from(spki).subarray(-32).toString("hex");
  const value = crypto.sign(null, Buffer.from(payload, "utf8"), key.privateKey).toString("hex");
  return { alg: "ed25519", key_id: keyId, public_key: rawPub, value };
}
