/**
 * directory — business-card/0.2 public directory and submission intake annex.
 *
 * Implements spec/public-directory-0.2.md:
 *   - public bundle format (card-public-bundle/0.2), signed public view only
 *   - submission envelope (card-submission/0.2), draft = untrusted
 *   - review states draft -> approved | rejected (reason required)
 *   - read-only listing entry (card-listing/0.2), references only
 *   - no-auto-publish: submitting cannot approve or write a listing
 *
 * The public read/submit surface needs no account or login. Review and
 * listing writes are internal operator actions; this module is pure and has
 * no storage or authentication of its own.
 */
import { createHash, createPublicKey, verify as cryptoVerify } from "crypto";
import { canonicalJson, cardHash } from "./business-md";
import { actingHash } from "./card-md";
import { tierViews } from "./tiers";
import { findSecretMaterial } from "./secret-scan";

export const DIRECTORY_FORMATS = {
  publicBundle: "card-public-bundle/0.2",
  submission: "card-submission/0.2",
  listing: "card-listing/0.2",
} as const;

export const CARD_FORMAT = "business-card/0.2";

export const REVIEW_STATES = ["draft", "approved", "rejected"] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export interface DirectoryCheck {
  ok: boolean;
  code: string | null;
  errors: string[];
}

export interface ReviewResult extends DirectoryCheck {
  submission?: any;
}

export interface ListingResult extends DirectoryCheck {
  listing?: any;
}

const HEX64 = /^[0-9a-f]{64}$/;
const ED25519_PUB = /^[0-9a-f]{64}$/;
const ED25519_SIG = /^[0-9a-f]{128}$/;
const SUBMISSION_ID_RE = /^sub_[a-z0-9][a-z0-9_-]{2,63}$/;
const LISTING_ID_RE = /^lst_[a-z0-9][a-z0-9_-]{2,63}$/;
const CARD_ID_RE = /^dna_[A-Za-z0-9._-]+$/;
const QR_HTTPS_RE =
  /^https:\/\/[a-z0-9.-]+\/cards\/(dna_[A-Za-z0-9._-]+)\?v=([1-9][0-9]*)&h=([0-9a-f]{64})$/;
const QR_CARD_RE =
  /^card:\/\/(dna_[A-Za-z0-9._-]+)\?v=([1-9][0-9]*)&h=([0-9a-f]{64})$/;
const CHAT_RE = /^(https:\/\/|mailto:|xmpp:|matrix:)[^\s]+$/;
const CALL_RE = /^(tel:|https:\/\/|sip:)[^\s]+$/;
const BUNDLE_URI_RE = /^(https:\/\/|ipfs:\/\/|nostr:)[^\s]+$/;
const DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const BUNDLE_KEYS = new Set([
  "format",
  "card_id",
  "card_version",
  "card_format",
  "card_hash",
  "acting_hash",
  "public_view",
  "view_hash",
  "signed_at",
  "signature",
]);
const SIGNATURE_KEYS = new Set(["alg", "key_id", "public_key", "value"]);
const SUBMISSION_KEYS = new Set([
  "format",
  "submission_id",
  "submitted_at",
  "state",
  "decision",
  "card_format",
  "card",
  "public_bundle",
  "doors",
]);
const DECISION_KEYS = new Set(["at", "by", "reason"]);
const LISTING_KEYS = new Set([
  "format",
  "listing_id",
  "card_id",
  "card_version",
  "card_hash",
  "acting_hash",
  "public_bundle",
  "doors",
  "listed_at",
]);
const BUNDLE_REF_KEYS = new Set(["format", "uri", "hash", "signature"]);
const DOOR_KEYS = new Set(["qr", "chat", "call"]);

/** Keys from the authorized/owner layers that must never reach a public document. */
const PRIVATE_LAYER_KEYS = new Set([
  "policies",
  "handoff",
  "knowledge",
  "field_provenance",
  "appendix",
  "strategy",
  "customers",
  "competitors",
  "insights",
  "visual",
  "ports",
  "infrastructure",
  "authorized_view",
  "owner_view",
  "private_view",
  "private_layer",
  "credential_ref",
  "credentials",
  "secrets",
]);

/** Fields that would let a submitter write or publish a listing directly. */
const SUBMIT_FORBIDDEN_KEYS = new Set([
  "listing",
  "listing_id",
  "listed_at",
  "public_listing",
  "published",
  "published_at",
]);

function isPlainObject(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isDateTime(v: unknown): boolean {
  return typeof v === "string" && DATE_TIME_RE.test(v) && !Number.isNaN(Date.parse(v));
}

function ok(): DirectoryCheck {
  return { ok: true, code: null, errors: [] };
}

function fail(code: string, ...errors: string[]): DirectoryCheck {
  return { ok: false, code, errors };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function unknownKeys(obj: Record<string, any>, allowed: Set<string>): string[] {
  return Object.keys(obj).filter((k) => !allowed.has(k));
}

function findForbiddenKey(value: unknown, forbidden: Set<string>, path = "$"): string[] {
  const out: string[] = [];
  if (Array.isArray(value)) {
    value.forEach((v, i) => out.push(...findForbiddenKey(v, forbidden, `${path}[${i}]`)));
  } else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (forbidden.has(k)) out.push(`${path}.${k}`);
      out.push(...findForbiddenKey(v, forbidden, `${path}.${k}`));
    }
  }
  return out;
}

function findCredRefs(value: unknown, path = "$"): string[] {
  const out: string[] = [];
  if (typeof value === "string") {
    if (value.includes("cred://")) out.push(path);
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => out.push(...findCredRefs(v, `${path}[${i}]`)));
  } else if (isPlainObject(value)) {
    for (const [k, v] of Object.entries(value)) {
      out.push(...findCredRefs(v, path === "$" ? `$.${k}` : `${path}.${k}`));
    }
  }
  return out;
}

function secretErrors(value: unknown): string[] {
  return findSecretMaterial(value);
}

/**
 * Canonical signing input for a public bundle: canonical JSON of the bundle
 * with `signature` removed. The signature covers every other field.
 */
export function publicBundleSigningInput(bundle: unknown): string {
  if (!isPlainObject(bundle)) throw new Error("publicBundleSigningInput: bundle must be an object");
  const unsigned: Record<string, any> = {};
  for (const [k, v] of Object.entries(bundle)) if (k !== "signature") unsigned[k] = v;
  return canonicalJson(unsigned);
}

/** Content address of the signed public bundle: sha256 of canonical full JSON. */
export function publicBundleHash(bundle: unknown): string {
  return sha256Hex(canonicalJson(bundle));
}

/** Build the unsigned public bundle payload from a verified card. */
export function unsignedPublicBundle(card: any, signedAt: string): Record<string, any> {
  const views = tierViews(card);
  return {
    format: DIRECTORY_FORMATS.publicBundle,
    card_id: card.id,
    card_version: card.version,
    card_format: CARD_FORMAT,
    card_hash: card.hash,
    acting_hash: card.acting_hash,
    public_view: views.public,
    view_hash: views.tier_hashes.public,
    signed_at: signedAt,
  };
}

function signatureShapeError(sig: unknown): string | null {
  if (!isPlainObject(sig)) return "signature must be an object";
  const unknown = unknownKeys(sig, SIGNATURE_KEYS);
  if (unknown.length) return `signature has unknown fields: ${unknown.join(", ")}`;
  if (sig.alg !== "ed25519") return "signature.alg must be ed25519";
  if (typeof sig.key_id !== "string" || !/^[A-Za-z0-9._:#-]{3,128}$/.test(sig.key_id))
    return "signature.key_id is invalid";
  if (typeof sig.public_key !== "string" || !ED25519_PUB.test(sig.public_key))
    return "signature.public_key must be 32-byte ed25519 hex";
  if (typeof sig.value !== "string" || !ED25519_SIG.test(sig.value))
    return "signature.value must be a 64-byte ed25519 signature in hex";
  return null;
}

export function verifyPublicBundleSignature(bundle: any): boolean {
  if (!isPlainObject(bundle)) return false;
  if (signatureShapeError(bundle.signature) !== null) return false;
  try {
    const spki = Buffer.concat([
      Buffer.from("302a300506032b6570032100", "hex"),
      Buffer.from(bundle.signature.public_key, "hex"),
    ]);
    const key = createPublicKey({ key: spki, format: "der", type: "spki" });
    return cryptoVerify(
      null,
      Buffer.from(publicBundleSigningInput(bundle), "utf8"),
      key,
      Buffer.from(bundle.signature.value, "hex")
    );
  } catch {
    return false;
  }
}

function parseQr(qr: string): { id: string; version: number; hash: string } | null {
  const m = qr.match(QR_HTTPS_RE) || qr.match(QR_CARD_RE);
  if (!m) return null;
  return { id: m[1], version: Number(m[2]), hash: m[3] };
}

function validateDoors(
  doors: unknown,
  expected?: { id: string; version: number; hash: string }
): DirectoryCheck {
  if (!isPlainObject(doors)) return fail("LISTING_DOORS_INVALID", "doors must be an object");
  const unknown = unknownKeys(doors, DOOR_KEYS);
  if (unknown.length)
    return fail("LISTING_UNKNOWN_FIELD", `doors has unknown fields: ${unknown.join(", ")}`);
  const names = Object.keys(doors);
  if (names.length === 0 || (!("qr" in doors) && !("chat" in doors)))
    return fail("LISTING_DOORS_INVALID", "doors needs at least a qr or chat door");

  for (const [name, value] of Object.entries(doors)) {
    if (typeof value !== "string" || value.length === 0 || value.length > 512)
      return fail("LISTING_DOORS_INVALID", `doors.${name} must be a non-empty string <= 512 chars`);
    if (value.includes("cred://"))
      return fail("LISTING_SECRET_MATERIAL", `doors.${name} must not carry a credential reference`);
    if (/(?:[?&](?:token|secret|password|passwd|api_key|apikey|key|credential|credential_ref)=)/i.test(value))
      return fail("LISTING_SECRET_MATERIAL", `doors.${name} carries a secret-shaped query parameter`);
    if (value.includes("private_key"))
      return fail("LISTING_PRIVATE_LEAK", `doors.${name} must not reference private key material`);
    const secret = secretErrors(value);
    if (secret.length)
      return fail("LISTING_SECRET_MATERIAL", `doors.${name} carries secret-shaped content`);
    if (name === "qr" && !parseQr(value))
      return fail(
        "LISTING_QR_INVALID",
        "doors.qr must be https://<host>/cards/<card_id>?v=<version>&h=<card_hash> or card://<card_id>?v=<version>&h=<card_hash>"
      );
    if (name === "chat" && !CHAT_RE.test(value))
      return fail("LISTING_DOORS_INVALID", "doors.chat must be an https, mailto, xmpp or matrix reference");
    if (name === "call" && !CALL_RE.test(value))
      return fail("LISTING_DOORS_INVALID", "doors.call must be a tel, sip or https reference");
  }

  if (expected && typeof doors.qr === "string") {
    const parsed = parseQr(doors.qr);
    if (!parsed) return fail("LISTING_QR_INVALID", "doors.qr is not a public card pointer");
    if (parsed.id !== expected.id)
      return fail("LISTING_QR_INVALID", "doors.qr card id does not match the listing card id");
    if (parsed.version !== expected.version)
      return fail("LISTING_VERSION_MISMATCH", "doors.qr version does not match the listing version");
    if (parsed.hash !== expected.hash)
      return fail("LISTING_HASH_MISMATCH", "doors.qr hash does not match the listing card hash");
  }
  return ok();
}

/**
 * Validate a signed public bundle. It carries only the public tier view;
 * private-layer keys, credential references and secret shapes are refused.
 */
export function validatePublicBundle(bundle: unknown): DirectoryCheck {
  if (!isPlainObject(bundle)) return fail("BUNDLE_INVALID", "public bundle must be an object");
  const unknown = unknownKeys(bundle, BUNDLE_KEYS);
  if (unknown.length)
    return fail("BUNDLE_UNKNOWN_FIELD", `public bundle has unknown fields: ${unknown.join(", ")}`);
  if (bundle.format !== DIRECTORY_FORMATS.publicBundle)
    return fail("BUNDLE_BAD_FORMAT", `format must be ${DIRECTORY_FORMATS.publicBundle}`);
  if (bundle.card_format !== CARD_FORMAT)
    return fail("BUNDLE_BAD_VERSION", `card_format must be ${CARD_FORMAT}`);
  if (typeof bundle.card_id !== "string" || !CARD_ID_RE.test(bundle.card_id))
    return fail("BUNDLE_INVALID", "card_id must match dna_<id>");
  if (!Number.isInteger(bundle.card_version) || bundle.card_version < 1)
    return fail("BUNDLE_BAD_VERSION", "card_version must be a positive integer");
  if (typeof bundle.card_hash !== "string" || !HEX64.test(bundle.card_hash))
    return fail("BUNDLE_INVALID", "card_hash must be 64-char lowercase hex");
  if (typeof bundle.acting_hash !== "string" || !HEX64.test(bundle.acting_hash))
    return fail("BUNDLE_INVALID", "acting_hash must be 64-char lowercase hex");
  if (!isPlainObject(bundle.public_view))
    return fail("BUNDLE_INVALID", "public_view must be an object");
  if (typeof bundle.view_hash !== "string" || !HEX64.test(bundle.view_hash))
    return fail("BUNDLE_INVALID", "view_hash must be 64-char lowercase hex");
  if (!isDateTime(bundle.signed_at))
    return fail("BUNDLE_INVALID", "signed_at must be an ISO date-time");

  const privateLeak = findForbiddenKey(bundle.public_view, PRIVATE_LAYER_KEYS);
  if (privateLeak.length)
    return fail("BUNDLE_PRIVATE_LEAK", `public_view carries private-layer keys: ${privateLeak.join(", ")}`);
  const credRefs = findCredRefs(bundle.public_view);
  if (credRefs.length)
    return fail("BUNDLE_PRIVATE_LEAK", `public_view carries credential references: ${credRefs.join(", ")}`);
  const secrets = secretErrors(bundle);
  if (secrets.length)
    return fail("BUNDLE_SECRET_MATERIAL", `public bundle carries ${secrets.join("; ")}`);

  const sigError = signatureShapeError(bundle.signature);
  if (sigError) return fail("BUNDLE_SIGNATURE_INVALID", sigError);

  const actualViewHash = sha256Hex(canonicalJson(bundle.public_view));
  if (actualViewHash !== bundle.view_hash)
    return fail("BUNDLE_VIEW_HASH_MISMATCH", "view_hash does not reproduce the canonical public_view hash");
  if (!verifyPublicBundleSignature(bundle))
    return fail("BUNDLE_SIGNATURE_INVALID", "ed25519 signature does not verify over the canonical bundle");

  return ok();
}

function validateDecision(
  decision: unknown,
  state: ReviewState
): DirectoryCheck {
  if (!isPlainObject(decision))
    return fail("SUBMISSION_INVALID", "decision must be null or an object");
  const unknown = unknownKeys(decision, DECISION_KEYS);
  if (unknown.length)
    return fail("SUBMISSION_INVALID", `decision has unknown fields: ${unknown.join(", ")}`);
  if (!isDateTime(decision.at))
    return fail("SUBMISSION_INVALID", "decision.at must be an ISO date-time");
  if (typeof decision.by !== "string" || decision.by.length < 2 || decision.by.length > 128)
    return fail("SUBMISSION_INVALID", "decision.by must be an opaque internal reviewer reference");
  if (secretErrors(decision.by).length || decision.by.includes("cred://"))
    return fail("SUBMISSION_SECRET_MATERIAL", "decision.by must not carry credential material");
  if (state === "rejected") {
    if (typeof decision.reason !== "string" || decision.reason.trim().length === 0)
      return fail("REVIEW_REASON_REQUIRED", "a rejected submission needs a non-empty reason");
  } else if (state === "approved") {
    if (decision.reason !== null)
      return fail("REVIEW_INVALID_DECISION", "an approved submission keeps decision.reason null");
  }
  return ok();
}

/**
 * Validate a submission envelope. By default this is the submitter intake
 * path: state must be draft, decision must be null, and no listing fields may
 * appear. Set `{reviewed:true}` to validate the queue record after an
 * internal review decision.
 */
export function validateSubmission(
  envelope: unknown,
  opts: { reviewed?: boolean } = {}
): DirectoryCheck {
  if (!isPlainObject(envelope))
    return fail("SUBMISSION_INVALID", "submission envelope must be an object");

  const forbidden = Object.keys(envelope).filter((k) => SUBMIT_FORBIDDEN_KEYS.has(k));
  if (forbidden.length)
    return fail(
      "SUBMISSION_CANNOT_PUBLISH",
      `submitters have no listing write; forbidden fields: ${forbidden.join(", ")}`
    );
  const unknown = unknownKeys(envelope, SUBMISSION_KEYS);
  if (unknown.length)
    return fail("SUBMISSION_UNKNOWN_FIELD", `submission has unknown fields: ${unknown.join(", ")}`);
  if (envelope.format !== DIRECTORY_FORMATS.submission)
    return fail("SUBMISSION_INVALID", `format must be ${DIRECTORY_FORMATS.submission}`);
  if (typeof envelope.submission_id !== "string" || !SUBMISSION_ID_RE.test(envelope.submission_id))
    return fail("SUBMISSION_INVALID", "submission_id must match sub_<id>");
  if (!isDateTime(envelope.submitted_at))
    return fail("SUBMISSION_INVALID", "submitted_at must be an ISO date-time");
  if (!REVIEW_STATES.includes(envelope.state as ReviewState))
    return fail("SUBMISSION_INVALID", "state must be draft, approved or rejected");

  if (!opts.reviewed) {
    if (envelope.state !== "draft" || envelope.decision !== null)
      return fail(
        "SUBMISSION_CANNOT_PUBLISH",
        "submitter intake accepts only state=draft with decision=null; review is an internal action"
      );
  } else if (envelope.state === "draft") {
    if (envelope.decision !== null)
      return fail("SUBMISSION_INVALID", "a draft submission keeps decision null");
  } else {
    const decisionCheck = validateDecision(envelope.decision, envelope.state as ReviewState);
    if (!decisionCheck.ok) return decisionCheck;
  }

  if (envelope.card_format !== CARD_FORMAT)
    return fail("SUBMISSION_BAD_VERSION", `card_format must be ${CARD_FORMAT}`);
  if (!isPlainObject(envelope.card))
    return fail("SUBMISSION_INVALID", "card must be a business-card/0.2 JSON object");
  const card = envelope.card;
  if (card.format !== undefined)
    return fail("SUBMISSION_INVALID", "card.format is frontmatter-only and must not appear in JSON");
  if (typeof card.id !== "string" || !CARD_ID_RE.test(card.id))
    return fail("SUBMISSION_INVALID", "card.id must match dna_<id>");
  if (!Number.isInteger(card.version) || card.version < 1)
    return fail("SUBMISSION_BAD_VERSION", "card.version must be a positive integer");
  if (card.status !== "draft" && card.status !== "owner-confirmed" && card.status !== "live")
    return fail("SUBMISSION_INVALID", "card.status must be draft, owner-confirmed or live");
  // A blank or whitespace-only name is missing. A name that has other characters
  // is kept exactly as submitted; this check does not trim it.
  if (
    !isPlainObject(card.identity) ||
    typeof card.identity.name !== "string" ||
    card.identity.name.trim() === ""
  )
    return fail("SUBMISSION_INVALID", "card.identity.name is required");
  if (typeof card.hash !== "string" || !HEX64.test(card.hash))
    return fail("SUBMISSION_HASH_MISMATCH", "card.hash must be 64-char lowercase hex");
  if (typeof card.acting_hash !== "string" || !HEX64.test(card.acting_hash))
    return fail("SUBMISSION_HASH_MISMATCH", "card.acting_hash must be 64-char lowercase hex");
  if (cardHash(card) !== card.hash)
    return fail("SUBMISSION_HASH_MISMATCH", "card.hash does not reproduce from the submitted card");
  if (actingHash(card) !== card.acting_hash)
    return fail("SUBMISSION_HASH_MISMATCH", "card.acting_hash does not reproduce from the submitted card");

  const bundleCheck = validatePublicBundle(envelope.public_bundle);
  if (!bundleCheck.ok) return bundleCheck;
  const bundle = envelope.public_bundle as Record<string, any>;
  if (bundle.card_id !== card.id)
    return fail("SUBMISSION_BUNDLE_MISMATCH", "public bundle card_id does not match the submitted card");
  if (bundle.card_version !== card.version)
    return fail("SUBMISSION_BAD_VERSION", "public bundle card_version does not match the submitted card");
  if (bundle.card_hash !== card.hash || bundle.acting_hash !== card.acting_hash)
    return fail("SUBMISSION_BUNDLE_MISMATCH", "public bundle hashes do not match the submitted card");

  const views = tierViews(card);
  if (bundle.view_hash !== views.tier_hashes.public)
    return fail("SUBMISSION_BUNDLE_MISMATCH", "public bundle view_hash is not the card's public tier hash");
  if (canonicalJson(bundle.public_view) !== canonicalJson(views.public))
    return fail(
      "SUBMISSION_BUNDLE_MISMATCH",
      "public bundle public_view is not the card's public tier view (null/missing fields must be preserved)"
    );

  const doorCheck = validateDoors(envelope.doors, {
    id: card.id,
    version: card.version,
    hash: card.hash,
  });
  if (!doorCheck.ok) return doorCheck;

  const secrets = secretErrors({ card, doors: envelope.doors });
  if (secrets.length)
    return fail("SUBMISSION_SECRET_MATERIAL", `submission carries ${secrets.join("; ")}`);

  return ok();
}

/** Submitter intake: validate only; never approve, never publish. */
export function intakeSubmission(envelope: unknown): DirectoryCheck {
  return validateSubmission(envelope, { reviewed: false });
}

/**
 * Internal review decision: draft -> approved | rejected. A rejection needs a
 * non-empty reason; approval keeps reason null. This returns the updated
 * queue record only: it does not create a listing entry (no auto-publish).
 */
export function reviewSubmission(
  envelope: unknown,
  decision: unknown
): ReviewResult {
  if (isPlainObject(envelope) && envelope.state !== undefined && envelope.state !== "draft")
    return fail("REVIEW_INVALID_TRANSITION", "only a draft submission can be reviewed") as ReviewResult;
  const before = validateSubmission(envelope, { reviewed: false });
  if (!before.ok) return before as ReviewResult;

  if (!isPlainObject(decision))
    return fail("REVIEW_INVALID_DECISION", "review decision must be an object") as ReviewResult;
  const unknown = unknownKeys(decision, new Set([...DECISION_KEYS, "state"]));
  if (unknown.length)
    return fail(
      "REVIEW_INVALID_DECISION",
      `review decision has unknown fields: ${unknown.join(", ")}`
    ) as ReviewResult;
  if (decision.state !== "approved" && decision.state !== "rejected")
    return fail("REVIEW_INVALID_DECISION", "review decision state must be approved or rejected") as ReviewResult;

  const record = JSON.parse(JSON.stringify(envelope));
  record.state = decision.state;
  record.decision = {
    at: decision.at,
    by: decision.by,
    reason: decision.reason === undefined ? null : decision.reason,
  };
  const check = validateSubmission(record, { reviewed: true });
  if (!check.ok) return check as ReviewResult;
  return { ok: true, code: null, errors: [], submission: record };
}

/**
 * Internal listing write: only an approved submission can produce a listing
 * entry. The entry is read-only and references only the signed public bundle
 * plus QR/chat/call door references. Callers persist it write-once; updates
 * require a new card version and a new listing entry.
 */
export function buildListingEntry(
  submission: unknown,
  opts: { listing_id: string; listed_at: string; bundle_uri: string }
): ListingResult {
  if (isPlainObject(submission) && submission.state !== "approved")
    return fail("LISTING_NOT_APPROVED", "a listing entry can only be built from an approved submission") as ListingResult;
  const check = validateSubmission(submission, { reviewed: true });
  if (!check.ok) return check as ListingResult;
  if (!isPlainObject(submission) || submission.state !== "approved")
    return fail("LISTING_NOT_APPROVED", "a listing entry can only be built from an approved submission") as ListingResult;
  if (!isPlainObject(opts))
    return fail("LISTING_INVALID", "listing options are required") as ListingResult;
  if (typeof opts.listing_id !== "string" || !LISTING_ID_RE.test(opts.listing_id))
    return fail("LISTING_INVALID", "listing_id must match lst_<id>") as ListingResult;
  if (!isDateTime(opts.listed_at))
    return fail("LISTING_INVALID", "listed_at must be an ISO date-time") as ListingResult;
  if (typeof opts.bundle_uri !== "string" || !BUNDLE_URI_RE.test(opts.bundle_uri))
    return fail("LISTING_INVALID", "bundle_uri must be an https, ipfs or nostr reference") as ListingResult;
  if (opts.bundle_uri.includes("cred://") || secretErrors(opts.bundle_uri).length)
    return fail("LISTING_SECRET_MATERIAL", "bundle_uri must not carry credentials or secrets") as ListingResult;

  const card = (submission as Record<string, any>).card;
  const bundle = (submission as Record<string, any>).public_bundle;
  const listing = {
    format: DIRECTORY_FORMATS.listing,
    listing_id: opts.listing_id,
    card_id: card.id,
    card_version: card.version,
    card_hash: card.hash,
    acting_hash: card.acting_hash,
    public_bundle: {
      format: bundle.format,
      uri: opts.bundle_uri,
      hash: publicBundleHash(bundle),
      signature: JSON.parse(JSON.stringify(bundle.signature)),
    },
    doors: JSON.parse(JSON.stringify((submission as Record<string, any>).doors)),
    listed_at: opts.listed_at,
  };
  const listingCheck = validateListingEntry(listing, bundle);
  if (!listingCheck.ok) return listingCheck as ListingResult;
  return { ok: true, code: null, errors: [], listing };
}

/**
 * Validate a read-only listing entry. It references only a signed public
 * bundle and public door pointers; private-layer keys, secrets and credential
 * references are refused. When `bundle` is supplied, hash/version binding to
 * the signed public bundle is checked too.
 */
export function validateListingEntry(entry: unknown, bundle?: unknown): DirectoryCheck {
  if (!isPlainObject(entry)) return fail("LISTING_INVALID", "listing entry must be an object");

  const privateLeak = findForbiddenKey(entry, PRIVATE_LAYER_KEYS);
  if (privateLeak.length)
    return fail("LISTING_PRIVATE_LEAK", `listing carries private-layer keys: ${privateLeak.join(", ")}`);
  const unknown = unknownKeys(entry, LISTING_KEYS);
  if (unknown.length)
    return fail("LISTING_UNKNOWN_FIELD", `listing has unknown fields: ${unknown.join(", ")}`);
  if (entry.format !== DIRECTORY_FORMATS.listing)
    return fail("LISTING_INVALID", `format must be ${DIRECTORY_FORMATS.listing}`);
  if (typeof entry.listing_id !== "string" || !LISTING_ID_RE.test(entry.listing_id))
    return fail("LISTING_INVALID", "listing_id must match lst_<id>");
  if (typeof entry.card_id !== "string" || !CARD_ID_RE.test(entry.card_id))
    return fail("LISTING_INVALID", "card_id must match dna_<id>");
  if (!Number.isInteger(entry.card_version) || entry.card_version < 1)
    return fail("LISTING_VERSION_MISMATCH", "card_version must be a positive integer");
  if (typeof entry.card_hash !== "string" || !HEX64.test(entry.card_hash))
    return fail("LISTING_HASH_MISMATCH", "card_hash must be 64-char lowercase hex");
  if (typeof entry.acting_hash !== "string" || !HEX64.test(entry.acting_hash))
    return fail("LISTING_HASH_MISMATCH", "acting_hash must be 64-char lowercase hex");
  if (!isDateTime(entry.listed_at))
    return fail("LISTING_INVALID", "listed_at must be an ISO date-time");

  if (!isPlainObject(entry.public_bundle))
    return fail("LISTING_INVALID", "public_bundle reference must be an object");
  const ref = entry.public_bundle;
  const unknownRef = unknownKeys(ref, BUNDLE_REF_KEYS);
  if (unknownRef.length)
    return fail("LISTING_UNKNOWN_FIELD", `public_bundle has unknown fields: ${unknownRef.join(", ")}`);
  if (ref.format !== DIRECTORY_FORMATS.publicBundle)
    return fail("LISTING_INVALID", `public_bundle.format must be ${DIRECTORY_FORMATS.publicBundle}`);
  if (typeof ref.uri !== "string" || !BUNDLE_URI_RE.test(ref.uri))
    return fail("LISTING_INVALID", "public_bundle.uri must be an https, ipfs or nostr reference");
  if (typeof ref.hash !== "string" || !HEX64.test(ref.hash))
    return fail("LISTING_BUNDLE_MISMATCH", "public_bundle.hash must be 64-char lowercase hex");
  const refSigError = signatureShapeError(ref.signature);
  if (refSigError) return fail("LISTING_SIGNATURE_INVALID", refSigError);

  const credRefs = findCredRefs(entry);
  if (credRefs.length)
    return fail("LISTING_SECRET_MATERIAL", `listing carries credential references: ${credRefs.join(", ")}`);
  const secrets = secretErrors(entry);
  if (secrets.length)
    return fail("LISTING_SECRET_MATERIAL", `listing carries ${secrets.join("; ")}`);

  const doorCheck = validateDoors(entry.doors, {
    id: entry.card_id,
    version: entry.card_version,
    hash: entry.card_hash,
  });
  if (!doorCheck.ok) return doorCheck;

  if (bundle !== undefined) {
    const bundleCheck = validatePublicBundle(bundle);
    if (!bundleCheck.ok) return bundleCheck;
    const b = bundle as Record<string, any>;
    if (b.card_id !== entry.card_id)
      return fail("LISTING_BUNDLE_MISMATCH", "listing card_id does not match the signed public bundle");
    if (b.card_version !== entry.card_version)
      return fail("LISTING_VERSION_MISMATCH", "listing version does not match the signed public bundle");
    if (b.card_hash !== entry.card_hash || b.acting_hash !== entry.acting_hash)
      return fail("LISTING_HASH_MISMATCH", "listing hash does not match the signed public bundle");
    if (publicBundleHash(b) !== ref.hash)
      return fail("LISTING_BUNDLE_MISMATCH", "public_bundle.hash does not reproduce the signed bundle");
    if (canonicalJson(ref.signature) !== canonicalJson(b.signature))
      return fail("LISTING_BUNDLE_MISMATCH", "public_bundle.signature does not match the signed bundle");
  }
  return ok();
}
