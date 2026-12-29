/**
 * directory — durable implementation of the Card-Protocol public-directory annex
 * (card-public-bundle/0.2, card-submission/0.2, card-listing/0.2).
 *
 * Storage is deliberately boring and fail-closed:
 *   <HELIX_COMPANIES>/_directory/submissions/<sub_id>.json  (0600)
 *   <HELIX_COMPANIES>/_directory/listings/<lst_id>.json     (0600)
 *   <HELIX_COMPANIES>/_directory/bundles/<sha256>.json      (0600)
 *   <HELIX_COMPANIES>/_directory/receipts/<rcpt_id>.json    (0600, chained)
 *
 * Drafts are untrusted queue records. Nothing becomes public until an internal
 * reviewer approves it AND a separate internal listing write builds an immutable
 * listing entry. Public reads only ever resolve a verified listing + bundle.
 * Demo/sandbox deployments can override the root with HELIX_DIRECTORY_ROOT.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { createRequire } from "module";
import { signDirectoryPayload } from "./publicBundle";

const loadCompiler = createRequire(__filename);
const COMPILER_DIST = path.resolve(__dirname, "../../../compiler/dist/index.js");

interface CompilerApi {
  DIRECTORY_FORMATS: { publicBundle: string; submission: string; listing: string };
  CARD_FORMAT: string;
  canonicalJson(value: unknown): string;
  cardHash(card: unknown): string;
  actingHash(card: unknown): string;
  unsignedPublicBundle(card: unknown, signedAt: string): Record<string, any>;
  publicBundleSigningInput(bundle: unknown): string;
  publicBundleHash(bundle: unknown): string;
  verifyPublicBundleSignature(bundle: unknown): boolean;
  validatePublicBundle(bundle: unknown): DirectoryCheck;
  validateSubmission(envelope: unknown, opts?: { reviewed?: boolean }): DirectoryCheck;
  intakeSubmission(envelope: unknown): DirectoryCheck;
  reviewSubmission(envelope: unknown, decision: unknown): DirectoryCheck & { submission?: any };
  buildListingEntry(
    submission: unknown,
    opts: { listing_id: string; listed_at: string; bundle_uri: string },
  ): DirectoryCheck & { listing?: any };
  validateListingEntry(entry: unknown, bundle?: unknown): DirectoryCheck;
}

export interface DirectoryCheck {
  ok: boolean;
  code: string | null;
  errors: string[];
}

export type DirectoryError = {
  ok: false;
  status: number;
  code: string;
  error: string;
  errors?: string[];
};

export type Ok<T extends object = {}> = { ok: true } & T;

function compiler(): CompilerApi {
  try {
    return loadCompiler(COMPILER_DIST) as CompilerApi;
  } catch (e) {
    throw new Error(
      `compiler not built at ${COMPILER_DIST} — run: cd dna-foundry/compiler && npm run build`,
    );
  }
}

function fail(status: number, code: string, error: string, errors?: string[]): DirectoryError {
  return errors ? { ok: false, status, code, error, errors } : { ok: false, status, code, error };
}

function checkFailed(check: DirectoryCheck, status = 400): DirectoryError {
  return fail(status, check.code ?? "DIRECTORY_INVALID", check.errors[0] ?? "directory validation failed", check.errors);
}

function nowIso(): string {
  return new Date().toISOString();
}

function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function directoryRoot(): string {
  const explicit = process.env.HELIX_DIRECTORY_ROOT?.trim();
  if (explicit) return explicit;
  const companies =
    process.env.HELIX_COMPANIES ||
    process.env.HELIX_COMPANIES_DIR ||
    "/etc/helix/companies";
  return path.join(companies, "_directory");
}

function submissionsDir(root = directoryRoot()): string {
  return path.join(root, "submissions");
}
function listingsDir(root = directoryRoot()): string {
  return path.join(root, "listings");
}
function bundlesDir(root = directoryRoot()): string {
  return path.join(root, "bundles");
}
function receiptsDir(root = directoryRoot()): string {
  return path.join(root, "receipts");
}

const SUBMISSION_ID_RE = /^sub_[a-z0-9][a-z0-9_-]{2,63}$/;
const LISTING_ID_RE = /^lst_[a-z0-9][a-z0-9_-]{2,63}$/;
const CARD_ID_RE = /^dna_[A-Za-z0-9._-]+$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export function isSubmissionId(v: unknown): v is string {
  return typeof v === "string" && SUBMISSION_ID_RE.test(v);
}
export function isListingId(v: unknown): v is string {
  return typeof v === "string" && LISTING_ID_RE.test(v);
}
export function isCardId(v: unknown): v is string {
  return typeof v === "string" && CARD_ID_RE.test(v) && !v.includes("..");
}

export function newSubmissionId(): string {
  return `sub_${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`;
}
export function newListingId(): string {
  return `lst_${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`;
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson<T = any>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function listJsonFiles(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".json") && !name.includes(".tmp-"))
      .map((name) => path.join(dir, name));
  } catch {
    return [];
  }
}

// ── receipts (per-directory hash chain) ────────────────────────────────────

export interface DirectoryReceipt {
  id: string;
  kind: "submission.approve" | "submission.reject" | "listing.publish" | "listing.demote";
  at: string;
  actor: string;
  card_id: string | null;
  card_hash: string | null;
  card_version: number | null;
  submission_id?: string;
  listing_id?: string | null;
  bundle_hash?: string | null;
  reason?: string | null;
  previous_receipt_hash: string;
  receipt_hash: string;
}

function previousReceiptHash(root: string): string {
  const rows = listJsonFiles(receiptsDir(root))
    .map((f) => readJson<DirectoryReceipt>(f))
    .filter((r): r is DirectoryReceipt => !!r && typeof r.receipt_hash === "string")
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
  return rows.length ? String(rows[rows.length - 1].receipt_hash) : "genesis";
}

function writeReceipt(
  root: string,
  body: Omit<DirectoryReceipt, "id" | "previous_receipt_hash" | "receipt_hash">,
): DirectoryReceipt {
  const previous = previousReceiptHash(root);
  const id = `dirrcpt_${sha256(`${body.kind}|${body.at}|${body.submission_id ?? ""}|${body.listing_id ?? ""}|${crypto.randomBytes(6).toString("hex")}`).slice(0, 16)}`;
  const withoutHash = { ...body, id, previous_receipt_hash: previous };
  const receipt: DirectoryReceipt = {
    ...withoutHash,
    receipt_hash: sha256(compiler().canonicalJson(withoutHash)),
  };
  writeJsonAtomic(path.join(receiptsDir(root), `${id}.json`), receipt);
  return receipt;
}

export function verifyDirectoryReceipt(receipt: DirectoryReceipt): boolean {
  const { receipt_hash: _h, ...body } = receipt;
  return sha256(compiler().canonicalJson(body)) === receipt.receipt_hash;
}

export function listDirectoryReceipts(root = directoryRoot()): DirectoryReceipt[] {
  return listJsonFiles(receiptsDir(root))
    .map((f) => readJson<DirectoryReceipt>(f))
    .filter((r): r is DirectoryReceipt => !!r)
    .sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

// ── public bundle compilation/signing ──────────────────────────────────────

export function compileDirectoryPublicBundle(
  card: any,
  opts: { signedAt?: string; keyId?: string } = {},
): Ok<{ bundle: Record<string, any> }> | DirectoryError {
  const c = compiler();
  if (!card || typeof card !== "object" || Array.isArray(card))
    return fail(400, "BUNDLE_INVALID", "card must be an object");
  if (typeof card.id !== "string" || !CARD_ID_RE.test(card.id))
    return fail(400, "BUNDLE_INVALID", "card.id must match dna_<id>");
  if (!Number.isInteger(card.version) || card.version < 1)
    return fail(400, "BUNDLE_BAD_VERSION", "card.version must be a positive integer");
  if (typeof card.hash !== "string" || !HEX64_RE.test(card.hash))
    return fail(400, "BUNDLE_INVALID", "card.hash must be 64-char lowercase hex");
  if (typeof card.acting_hash !== "string" || !HEX64_RE.test(card.acting_hash))
    return fail(400, "BUNDLE_INVALID", "card.acting_hash must be 64-char lowercase hex");
  if (c.cardHash(card) !== card.hash)
    return fail(400, "SUBMISSION_HASH_MISMATCH", "card.hash does not reproduce from the card");
  if (c.actingHash(card) !== card.acting_hash)
    return fail(400, "SUBMISSION_HASH_MISMATCH", "card.acting_hash does not reproduce from the card");
  const signedAt = opts.signedAt ?? nowIso();
  const unsigned = c.unsignedPublicBundle(card, signedAt);
  const keyId = opts.keyId ?? `${card.id}#owner`;
  const signature = signDirectoryPayload(c.publicBundleSigningInput(unsigned), keyId);
  const bundle = { ...unsigned, signature };
  const check = c.validatePublicBundle(bundle);
  if (!check.ok) return checkFailed(check);
  return { ok: true, bundle };
}

// ── submission intake ───────────────────────────────────────────────────────

const WRAPPER_KEYS = new Set(["card", "public_bundle", "doors", "card_format"]);

/**
 * The public submit form may post a bare {card, public_bundle, doors} payload.
 * Those are server-enveloped as an untrusted draft. A full envelope (anything
 * carrying `format`, submission metadata, or any unknown/listing field) is
 * validated EXACTLY as sent: no server-side defaults can hide a forged state.
 */
export function normalizeIntakeInput(
  input: unknown,
  opts: { submissionId?: string; submittedAt?: string } = {},
): unknown {
  if (!input || typeof input !== "object" || Array.isArray(input)) return input;
  const rec = input as Record<string, unknown>;
  const keys = Object.keys(rec);
  const looksEnvelope =
    "format" in rec ||
    "submission_id" in rec ||
    "submitted_at" in rec ||
    "state" in rec ||
    "decision" in rec ||
    keys.some((k) => !WRAPPER_KEYS.has(k));
  if (looksEnvelope) return input;
  if (!("card" in rec) || !("public_bundle" in rec) || !("doors" in rec)) return input;
  return {
    format: "card-submission/0.2",
    submission_id: opts.submissionId ?? newSubmissionId(),
    submitted_at: opts.submittedAt ?? nowIso(),
    state: "draft",
    decision: null,
    card_format: rec.card_format ?? "business-card/0.2",
    card: rec.card,
    public_bundle: rec.public_bundle,
    doors: rec.doors,
  };
}

/**
 * Submit-card intake for the public no-login form.
 *
 * Two accepted shapes, both fail-closed:
 *   1. A full `card-submission/0.2` envelope (or bare {card, public_bundle,
 *      doors}) — validated EXACTLY as sent; nothing is filled in.
 *   2. The convenience `{card, doors?}` shape from the public form — the
 *      server computes missing card content hashes (hash is not an optional
 *      field; all other nulls/missing fields are preserved), derives the
 *      `public` tier view, signs a `card-public-bundle/0.2` with the managed
 *      directory key, and wraps the record as `state: "draft"`, `decision: null`.
 *      This is still UNTRUSTED: nothing is listed until internal approval and a
 *      separate internal listing write.
 */
export function submitPublicCard(
  raw: unknown,
  opts: {
    submissionId?: string;
    submittedAt?: string;
    signedAt?: string;
    root?: string;
    publicBaseUrl?: string;
  } = {},
): Ok<{ submission: any; listed: false; trusted: false }> | DirectoryError {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return fail(400, "SUBMISSION_INVALID", "submission must be an object");
  const rec = raw as Record<string, any>;
  const keys = Object.keys(rec);
  const envelopeLike =
    "format" in rec ||
    "submission_id" in rec ||
    "submitted_at" in rec ||
    "state" in rec ||
    "decision" in rec ||
    "public_bundle" in rec ||
    "card_format" in rec ||
    keys.some((k) => k !== "card" && k !== "doors");
  if (envelopeLike) return intakeDirectorySubmission(raw, opts);

  const unknown = keys.filter((k) => k !== "card" && k !== "doors");
  if (unknown.length)
    return fail(
      400,
      "SUBMISSION_UNKNOWN_FIELD",
      `submission has unknown fields: ${unknown.join(", ")}`,
    );
  if (!rec.card || typeof rec.card !== "object" || Array.isArray(rec.card))
    return fail(400, "SUBMISSION_INVALID", "card object is required");

  // Deep clone: intake must never mutate the caller's object.
  const card = JSON.parse(JSON.stringify(rec.card)) as Record<string, any>;
  const c = compiler();
  if (typeof card.id !== "string" || !isCardId(card.id))
    return fail(400, "SUBMISSION_INVALID", "card.id must match dna_<id>");
  if (!Number.isInteger(card.version) || card.version < 1)
    return fail(400, "SUBMISSION_BAD_VERSION", "card.version must be a positive integer");
  if (card.format !== undefined)
    return fail(400, "SUBMISSION_INVALID", "card.format is frontmatter-only and must not appear in JSON");
  if (card.status !== "draft" && card.status !== "owner-confirmed" && card.status !== "live")
    return fail(400, "SUBMISSION_INVALID", "card.status must be draft, owner-confirmed or live");
  // A blank or whitespace-only name is missing. A name that has other characters
  // is kept exactly as submitted; this check does not trim it.
  const identityName =
    card.identity && typeof card.identity === "object" && !Array.isArray(card.identity)
      ? card.identity.name
      : undefined;
  if (typeof identityName !== "string" || identityName.trim() === "")
    return fail(400, "SUBMISSION_INVALID", "card.identity.name is required");

  // Content hashes are derivable integrity fields, not fabricated defaults.
  // If supplied they are verified below; if omitted they are computed once
  // here so the submitted card carries its real content address.
  if (card.acting_hash === undefined) card.acting_hash = c.actingHash(card);
  if (card.hash === undefined) card.hash = c.cardHash(card);

  const submittedAt = opts.submittedAt ?? nowIso();
  const compiled = compileDirectoryPublicBundle(card, {
    signedAt: opts.signedAt ?? submittedAt,
    keyId: `${card.id}#owner`,
  });
  if (!compiled.ok) return compiled;

  let doors = rec.doors;
  if (doors === undefined) {
    const base = (opts.publicBaseUrl ?? "").trim().replace(/\/+$/, "");
    const qr =
      /^https:\/\/[^\s/]+$/.test(base)
        ? `${base}/cards/${card.id}?v=${card.version}&h=${card.hash}`
        : `card://${card.id}?v=${card.version}&h=${card.hash}`;
    doors = { qr };
  }

  const envelope = {
    format: c.DIRECTORY_FORMATS.submission,
    submission_id: opts.submissionId ?? newSubmissionId(),
    submitted_at: submittedAt,
    state: "draft",
    decision: null,
    card_format: c.CARD_FORMAT,
    card,
    public_bundle: compiled.bundle,
    doors,
  };
  return intakeDirectorySubmission(envelope, opts);
}

export function intakeDirectorySubmission(
  raw: unknown,
  opts: { submissionId?: string; submittedAt?: string; root?: string } = {},
): Ok<{ submission: any; listed: false; trusted: false }> | DirectoryError {
  const c = compiler();
  const root = opts.root ?? directoryRoot();
  const candidate = normalizeIntakeInput(raw, opts);
  const check = c.intakeSubmission(candidate);
  if (!check.ok) return checkFailed(check, 400);
  const submission = candidate as Record<string, any>;
  const id = submission.submission_id as string;
  const file = path.join(submissionsDir(root), `${id}.json`);
  if (fs.existsSync(file))
    return fail(409, "SUBMISSION_DUPLICATE", "a submission with that submission_id already exists");
  writeJsonAtomic(file, submission);
  return { ok: true, submission, listed: false, trusted: false };
}

export function listDirectorySubmissions(
  root = directoryRoot(),
): Array<Record<string, any>> {
  const c = compiler();
  const rows: Array<Record<string, any>> = [];
  for (const f of listJsonFiles(submissionsDir(root))) {
    const submission = readJson<Record<string, any>>(f);
    if (!submission) continue;
    const state = submission.state;
    const reviewed = state === "approved" || state === "rejected";
    const check = reviewed
      ? c.validateSubmission(submission, { reviewed: true })
      : c.validateSubmission(submission, { reviewed: false });
    if (!check.ok) continue;
    rows.push(submission);
  }
  return rows.sort((a, b) => String(b.submitted_at).localeCompare(String(a.submitted_at)));
}

export function readDirectorySubmission(
  id: string,
  root = directoryRoot(),
): Record<string, any> | null {
  if (!isSubmissionId(id)) return null;
  return readJson<Record<string, any>>(path.join(submissionsDir(root), `${id}.json`));
}

export function reviewDirectorySubmission(
  id: string,
  state: "approved" | "rejected",
  body: { by?: unknown; at?: unknown; reason?: unknown; actor: string; root?: string },
): Ok<{ submission: any; receipt: DirectoryReceipt; listed: false }> | DirectoryError {
  const root = body.root ?? directoryRoot();
  const existing = readDirectorySubmission(id, root);
  if (!existing) return fail(404, "SUBMISSION_NOT_FOUND", "no such draft submission");
  if (existing.state !== "draft")
    return fail(409, "REVIEW_INVALID_TRANSITION", "only a draft submission can be reviewed");
  const at = typeof body.at === "string" && body.at ? body.at : nowIso();
  const by = typeof body.by === "string" && body.by ? body.by : body.actor;
  const decision = {
    state,
    at,
    by,
    reason: state === "rejected" ? (body.reason === undefined ? null : body.reason) : (body.reason === undefined ? null : body.reason),
  };
  const result = compiler().reviewSubmission(existing, decision);
  if (!result.ok || !result.submission) return checkFailed(result as DirectoryCheck, 400);
  const updated = result.submission;
  writeJsonAtomic(path.join(submissionsDir(root), `${id}.json`), updated);
  const receipt = writeReceipt(root, {
    kind: state === "approved" ? "submission.approve" : "submission.reject",
    at,
    actor: body.actor,
    card_id: updated.card?.id ?? null,
    card_hash: updated.card?.hash ?? null,
    card_version: updated.card?.version ?? null,
    submission_id: id,
    reason: state === "rejected" ? String(updated.decision?.reason ?? "") : null,
  });
  return { ok: true, submission: updated, receipt, listed: false };
}

// ── listing writes / reads / demotion ──────────────────────────────────────

function listListingFiles(root: string): string[] {
  return listJsonFiles(listingsDir(root));
}

function bundleFileFor(root: string, hash: string): string {
  return path.join(bundlesDir(root), `${hash}.json`);
}

function readBundleByHash(root: string, hash: string): Record<string, any> | null {
  if (typeof hash !== "string" || !HEX64_RE.test(hash)) return null;
  const bundle = readJson<Record<string, any>>(bundleFileFor(root, hash));
  if (!bundle) return null;
  const c = compiler();
  if (!c.validatePublicBundle(bundle).ok) return null;
  if (c.publicBundleHash(bundle) !== hash) return null;
  return bundle;
}

function verifiedListings(root: string): Array<{ listing: any; bundle: any }> {
  const c = compiler();
  const out: Array<{ listing: any; bundle: any }> = [];
  for (const f of listListingFiles(root)) {
    const listing = readJson<Record<string, any>>(f);
    if (!listing) continue;
    const bundle = readBundleByHash(root, String(listing.public_bundle?.hash ?? ""));
    if (!bundle) continue;
    if (!c.validateListingEntry(listing, bundle).ok) continue;
    out.push({ listing, bundle });
  }
  return out;
}

/** Active directory view: newest listed version per card id; invalid entries skipped. */
export function listPublicDirectory(root = directoryRoot()): Array<{ listing: any; bundle: any }> {
  const byCard = new Map<string, { listing: any; bundle: any }>();
  for (const entry of verifiedListings(root)) {
    const cardId = String(entry.listing.card_id);
    const prev = byCard.get(cardId);
    if (!prev) {
      byCard.set(cardId, entry);
      continue;
    }
    const newer =
      Number(entry.listing.card_version) > Number(prev.listing.card_version) ||
      (Number(entry.listing.card_version) === Number(prev.listing.card_version) &&
        String(entry.listing.listed_at) > String(prev.listing.listed_at));
    if (newer) byCard.set(cardId, entry);
  }
  return [...byCard.values()].sort((a, b) =>
    String(b.listing.listed_at).localeCompare(String(a.listing.listed_at)),
  );
}

export function getPublicDirectoryCard(
  cardId: string,
  root = directoryRoot(),
): { listing: any; bundle: any } | null {
  if (!isCardId(cardId)) return null;
  return listPublicDirectory(root).find((e) => e.listing.card_id === cardId) ?? null;
}

export function getPublicDirectoryBundle(
  hash: string,
  root = directoryRoot(),
): Record<string, any> | null {
  return readBundleByHash(root, hash);
}

/**
 * Public bundle fetch — only bundles referenced by an ACTIVE listing resolve.
 * A demoted listing disappears immediately even though its content-addressed
 * bundle file may remain on disk for receipts/audit.
 */
export function getListedPublicBundle(
  hash: string,
  root = directoryRoot(),
): Record<string, any> | null {
  if (typeof hash !== "string" || !HEX64_RE.test(hash)) return null;
  const entry = listPublicDirectory(root).find(
    (e) => e.listing.public_bundle?.hash === hash,
  );
  return entry ? entry.bundle : null;
}

export function publicListingDetail(entry: { listing: any; bundle: any }): Record<string, any> {
  const view = publicCardView(entry);
  return {
    ...publicListingView(entry),
    view_hash: view.view_hash,
    signed_at: view.signed_at,
    public_view: view.public_view,
  };
}

export function publishDirectorySubmission(
  id: string,
  opts: { baseUrl: string; actor: string; listingId?: string; listedAt?: string; root?: string },
): Ok<{ listing: any; bundle: any; receipt: DirectoryReceipt; already_listed?: boolean }> | DirectoryError {
  const c = compiler();
  const root = opts.root ?? directoryRoot();
  const submission = readDirectorySubmission(id, root);
  if (!submission) return fail(404, "SUBMISSION_NOT_FOUND", "no such submission");
  if (submission.state !== "approved")
    return fail(409, "LISTING_NOT_APPROVED", "a listing entry can only be built from an approved submission");
  const bundle = submission.public_bundle as Record<string, any>;
  const bundleHash = c.publicBundleHash(bundle);
  const existing = verifiedListings(root).find(
    ({ listing }) =>
      listing.card_id === submission.card.id &&
      Number(listing.card_version) === Number(submission.card.version) &&
      listing.card_hash === submission.card.hash,
  );
  if (existing) return { ok: true, ...existing, receipt: writeReceipt(root, {
    kind: "listing.publish",
    at: nowIso(),
    actor: opts.actor,
    card_id: existing.listing.card_id,
    card_hash: existing.listing.card_hash,
    card_version: existing.listing.card_version,
    submission_id: id,
    listing_id: existing.listing.listing_id,
    bundle_hash: bundleHash,
  }), already_listed: true };

  let base = opts.baseUrl.trim().replace(/\/+$/, "");
  if (!/^https:\/\/[^\s]+$/.test(base))
    return fail(400, "LISTING_INVALID", "baseUrl must be an https:// origin for bundle and QR pointers");
  const bundleUri = `${base}/api/directory/bundles/${bundleHash}.json`;
  const listingId = opts.listingId ?? newListingId();
  if (!isListingId(listingId))
    return fail(400, "LISTING_INVALID", "listing id must match lst_<id>");
  const listedAt = opts.listedAt ?? nowIso();
  const built = c.buildListingEntry(submission, {
    listing_id: listingId,
    listed_at: listedAt,
    bundle_uri: bundleUri,
  });
  if (!built.ok || !built.listing) return checkFailed(built as DirectoryCheck, 409);
  const listing = built.listing;
  const finalCheck = c.validateListingEntry(listing, bundle);
  if (!finalCheck.ok) return checkFailed(finalCheck, 409);

  // Bundle first, then the immutable listing that references it.
  writeJsonAtomic(bundleFileFor(root, bundleHash), bundle);
  writeJsonAtomic(path.join(listingsDir(root), `${listingId}.json`), listing);
  const receipt = writeReceipt(root, {
    kind: "listing.publish",
    at: listedAt,
    actor: opts.actor,
    card_id: listing.card_id,
    card_hash: listing.card_hash,
    card_version: listing.card_version,
    submission_id: id,
    listing_id: listingId,
    bundle_hash: bundleHash,
  });
  return { ok: true, listing, bundle, receipt };
}

export function demoteDirectoryListing(
  opts: { listingId?: string; cardId?: string; actor: string; reason?: string; root?: string },
): Ok<{ removed: Array<{ listing_id: string; card_id: string }>; receipt: DirectoryReceipt }> | DirectoryError {
  const root = opts.root ?? directoryRoot();
  if (!opts.listingId && !opts.cardId)
    return fail(400, "LISTING_INVALID", "listingId or cardId is required");
  const removed: Array<{ listing_id: string; card_id: string }> = [];
  const removedRows: Array<{ listing_id: string; card_id: string; card_hash: string; card_version: number }> = [];
  for (const f of listListingFiles(root)) {
    const listing = readJson<Record<string, any>>(f);
    if (!listing) continue;
    const matchListing = opts.listingId && listing.listing_id === opts.listingId;
    const matchCard = opts.cardId && listing.card_id === opts.cardId;
    if (!matchListing && !matchCard) continue;
    try {
      fs.unlinkSync(f);
      removed.push({ listing_id: listing.listing_id, card_id: listing.card_id });
      removedRows.push({
        listing_id: listing.listing_id,
        card_id: listing.card_id,
        card_hash: listing.card_hash,
        card_version: listing.card_version,
      });
    } catch {
      /* a concurrently removed file is already demoted */
    }
  }
  if (removed.length === 0)
    return fail(404, "LISTING_NOT_FOUND", "no active listing matched");
  const first = removedRows[0];
  const receipt = writeReceipt(root, {
    kind: "listing.demote",
    at: nowIso(),
    actor: opts.actor,
    card_id: first.card_id,
    card_hash: first.card_hash,
    card_version: first.card_version,
    listing_id: first.listing_id,
    reason: opts.reason ?? null,
  });
  return { ok: true, removed, receipt };
}

/** Public projection returned by directory read routes — never includes card body/private fields. */
export function publicCardView(entry: { listing: any; bundle: any }): Record<string, any> {
  const { listing, bundle } = entry;
  const identity = bundle.public_view?.identity ?? {};
  return {
    card_id: listing.card_id,
    card_version: listing.card_version,
    card_hash: listing.card_hash,
    acting_hash: listing.acting_hash,
    status: "approved",
    listed: true,
    listed_at: listing.listed_at,
    name: typeof identity.name === "string" ? identity.name : null,
    tagline: typeof identity.tagline === "string" ? identity.tagline : null,
    public_view: bundle.public_view,
    view_hash: bundle.view_hash,
    signed_at: bundle.signed_at,
    doors: listing.doors,
    public_bundle: {
      format: listing.public_bundle.format,
      uri: listing.public_bundle.uri,
      hash: listing.public_bundle.hash,
      signature: listing.public_bundle.signature,
    },
    listing,
  };
}

export function publicListingView(entry: { listing: any; bundle: any }): Record<string, any> {
  const view = publicCardView(entry);
  return {
    card_id: view.card_id,
    card_version: view.card_version,
    card_hash: view.card_hash,
    acting_hash: view.acting_hash,
    status: view.status,
    listed_at: view.listed_at,
    name: view.name,
    tagline: view.tagline,
    doors: view.doors,
    public_bundle: view.public_bundle,
  };
}
