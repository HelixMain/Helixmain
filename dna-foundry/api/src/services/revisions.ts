/**
 * revisions — persisted, hash-verified company history with revert.
 *
 * The changelog records WHICH FIELDS changed and is hash-chained, but it cannot
 * rebuild a card: it stores field paths, not values. A company therefore had no
 * way back to an earlier state, and "revert" would have meant re-extracting or
 * hand-editing, either of which silently changes the card hash.
 *
 * Here a revision is a full card snapshot whose two hashes come from the
 * compiler's own canonical functions (the same code that emits CARD.md), so a
 * revision is verifiable against the card it claims to be:
 *
 *   <company>/revisions/<seq>-<hash12>.json   {meta, card}
 *   <company>/receipts/revert-<id>.json       one receipt per revert, hash-chained
 *
 * Rules:
 *   - A revision is only trusted if its stored hash still matches a recomputed
 *     hash of its own stored card. Tampered or hand-edited snapshots are refused,
 *     never reverted to.
 *   - Revert APPENDS: the prior state becomes the new head, and that new state is
 *     captured as its own revision, so history is never rewritten and the revert
 *     itself is reversible.
 *   - A failed revert (hash mismatch, unknown revision) changes nothing on disk.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { createRequire } from "module";
import { appendChange } from "./changelog";

const loadCompiler = createRequire(__filename);
// The compiler is the ONE definition of these hashes; re-implementing them in the
// API is how the two drift apart. Path is relative to dist/services at runtime.
const COMPILER_DIST = path.resolve(__dirname, "../../../compiler/dist/index.js");

interface CardDiff {
  from_version: number;
  to_version: number;
  added: string[];
  removed: string[];
  changed: { path: string; from: unknown; to: unknown }[];
}

interface CompilerHashes {
  cardHash(card: unknown): string;
  actingHash(card: unknown): string;
  diffCards(a: unknown, b: unknown): CardDiff;
}

let compiler: CompilerHashes | null = null;
function hashes(): CompilerHashes {
  if (compiler) return compiler;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    compiler = loadCompiler(COMPILER_DIST) as CompilerHashes;
  } catch (e) {
    throw new Error(
      `compiler not built at ${COMPILER_DIST} — run: cd dna-foundry/compiler && npm run build`,
    );
  }
  if (typeof compiler.cardHash !== "function" || typeof compiler.actingHash !== "function") {
    throw new Error("compiler dist does not export cardHash/actingHash");
  }
  return compiler;
}

export interface RevisionMeta {
  revision_id: string;
  company_id: string;
  seq: number;
  card_id: string;
  card_version: number;
  hash: string;
  acting_hash: string;
  created_at: string;
  author: string;
  reason?: string;
  /** revision this one replaced, for a revert trail */
  reverted_from?: string;
}

interface RevisionFile {
  meta: RevisionMeta;
  card: Record<string, unknown>;
}

export interface RevertReceipt {
  id: string;
  kind: "card.revert";
  company_id: string;
  revision_id: string;
  from_hash: string;
  to_hash: string;
  acting_hash: string;
  author: string;
  at: string;
  changelog_entry: string | null;
  previous_receipt_hash: string;
  receipt_hash: string;
}

function companyDir(companiesRoot: string, companyId: string): string {
  return path.join(companiesRoot, companyId);
}

function revisionsDir(companiesRoot: string, companyId: string): string {
  return path.join(companyDir(companiesRoot, companyId), "revisions");
}

function receiptsDir(companiesRoot: string, companyId: string): string {
  return path.join(companyDir(companiesRoot, companyId), "receipts");
}

function cardPath(companiesRoot: string, companyId: string): string {
  return path.join(companyDir(companiesRoot, companyId), "card.json");
}

function readJson<T>(p: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeJsonAtomic(p: string, value: unknown): void {
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, p);
}

function sha256(input: string): string {
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

/** Every revision file on disk, oldest first. Meta only. */
export function listRevisions(companiesRoot: string, companyId: string): RevisionMeta[] {
  const dir = revisionsDir(companiesRoot, companyId);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const out: RevisionMeta[] = [];
  for (const n of names) {
    const file = readJson<RevisionFile>(path.join(dir, n));
    if (file?.meta) out.push(file.meta);
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/**
 * Snapshot the card currently on disk as the next revision.
 *
 * Returns the existing head when the card has not changed, so a compile that
 * produced identical content does not litter the history with duplicates.
 */
export function captureRevision(
  companiesRoot: string,
  companyId: string,
  opts: { author: string; reason?: string; revertedFrom?: string } = { author: "system" },
): RevisionMeta | null {
  const card = readJson<Record<string, unknown>>(cardPath(companiesRoot, companyId));
  if (!card) return null;
  const h = hashes();
  const hash = h.cardHash(card);
  const acting = h.actingHash(card);
  const existing = listRevisions(companiesRoot, companyId);
  const head = existing[existing.length - 1];
  if (head && head.hash === hash) return head;

  const seq = (head?.seq ?? 0) + 1;
  const meta: RevisionMeta = {
    revision_id: `rev_${String(seq).padStart(3, "0")}_${hash.slice(0, 12)}`,
    company_id: companyId,
    seq,
    card_id: String(card.id ?? card.card_id ?? ""),
    card_version: Number(card.version ?? 1),
    hash,
    acting_hash: acting,
    created_at: new Date().toISOString(),
    author: opts.author,
    reason: opts.reason,
    reverted_from: opts.revertedFrom,
  };
  const dir = revisionsDir(companiesRoot, companyId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJsonAtomic(path.join(dir, `${String(seq).padStart(3, "0")}-${hash.slice(0, 12)}.json`), {
    meta,
    card,
  });
  return meta;
}

function findRevision(companiesRoot: string, companyId: string, revisionId: string): RevisionFile | null {
  const meta = listRevisions(companiesRoot, companyId).find((m) => m.revision_id === revisionId);
  if (!meta) return null;
  const file = readJson<RevisionFile>(
    path.join(revisionsDir(companiesRoot, companyId), `${String(meta.seq).padStart(3, "0")}-${meta.hash.slice(0, 12)}.json`),
  );
  return file && file.card ? file : null;
}

/** Previous receipt in the company's ONE chain.
 *
 * Revert and bundle receipts share a directory and a chain: an auditor reading
 * the receipts should see the company's decisions in order, not three parallel
 * chains that each claim to start at genesis. */
function lastReceiptHash(companiesRoot: string, companyId: string): string {
  const dir = receiptsDir(companiesRoot, companyId);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return "genesis";
  }
  const receipts = names
    .map((n) => readJson<RevertReceipt>(path.join(dir, n)))
    .filter((r): r is RevertReceipt => !!r && typeof r.receipt_hash === "string")
    .sort((a, b) => (a.at < b.at ? -1 : 1));
  return receipts.length ? receipts[receipts.length - 1].receipt_hash : "genesis";
}

export type RevertResult =
  | { ok: true; receipt: RevertReceipt; revision: RevisionMeta }
  | { ok: false; code: number; error: string };

/**
 * Revert the company's card to a stored revision.
 *
 * Order matters: verify the stored revision's hash FIRST, then diff, then write,
 * then changelog, then receipt. A refusal therefore leaves the card untouched.
 */
export async function revertToRevision(
  companiesRoot: string,
  companyId: string,
  revisionId: string,
  opts: { author: string; reason?: string },
): Promise<RevertResult> {
  const file = findRevision(companiesRoot, companyId, revisionId);
  if (!file) return { ok: false, code: 404, error: `unknown revision ${revisionId}` };

  const h = hashes();
  // Fail closed on a tampered snapshot: the stored hash must describe the stored
  // card, or we would be reverting to something that never existed.
  const recomputed = h.cardHash(file.card);
  if (recomputed !== file.meta.hash) {
    return {
      ok: false,
      code: 409,
      error: `revision ${revisionId} fails its own hash check (stored ${file.meta.hash.slice(0, 12)}, recomputed ${recomputed.slice(0, 12)})`,
    };
  }

  const current = readJson<Record<string, unknown>>(cardPath(companiesRoot, companyId));
  const fromHash = current ? h.cardHash(current) : "";

  const diff = current ? h.diffCards(current, file.card) : null;
  // The changelog speaks in dot-notation field paths, the same vocabulary the
  // extractor writes, so history stays one format rather than two.
  const changedFields = diff
    ? [...diff.added, ...diff.removed, ...diff.changed.map((c) => c.path)].sort()
    : [];

  // Capture the pre-revert state IF it is not already a revision, so the revert
  // itself can be undone. Never invents a revision for an unchanged card.
  if (current && fromHash !== file.meta.hash) {
    captureRevision(companiesRoot, companyId, {
      author: opts.author,
      reason: `before revert to ${revisionId}`,
    });
  }

  writeJsonAtomic(cardPath(companiesRoot, companyId), file.card);

  let changelogEntry: string | null = null;
  try {
    const entry = await appendChange(
      path.join(companyDir(companiesRoot, companyId), "changelog.json"),
      String(file.card.id ?? ""),
      companyId,
      changedFields,
      "restored",
      opts.author,
      opts.reason ?? `revert to ${revisionId}`,
    );
    changelogEntry = (entry as { entryHash?: string })?.entryHash ?? null;
  } catch {
    /* the card is restored; a changelog failure must not undo it */
  }

  const revision = captureRevision(companiesRoot, companyId, {
    author: opts.author,
    reason: opts.reason ? `revert: ${opts.reason}` : `revert to ${revisionId}`,
    revertedFrom: revisionId,
  });
  if (!revision) return { ok: false, code: 500, error: "card written but not captured" };

  const at = new Date().toISOString();
  const previous = lastReceiptHash(companiesRoot, companyId);
  const body = {
    id: `revrcpt_${sha256(`${companyId}|${revisionId}|${at}`).slice(0, 16)}`,
    kind: "card.revert" as const,
    company_id: companyId,
    revision_id: revisionId,
    from_hash: fromHash,
    to_hash: file.meta.hash,
    acting_hash: file.meta.acting_hash,
    author: opts.author,
    at,
    changelog_entry: changelogEntry,
    previous_receipt_hash: previous,
  };
  const receipt: RevertReceipt = { ...body, receipt_hash: sha256(JSON.stringify(body)) };

  const dir = receiptsDir(companiesRoot, companyId);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeJsonAtomic(path.join(dir, `revert-${receipt.id}.json`), receipt);

  return { ok: true, receipt, revision };
}

export function listRevertReceipts(companiesRoot: string, companyId: string): RevertReceipt[] {
  const dir = receiptsDir(companiesRoot, companyId);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.startsWith("revert-") && n.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .map((n) => readJson<RevertReceipt>(path.join(dir, n)))
    .filter((r): r is RevertReceipt => !!r)
    .sort((a, b) => (a.at < b.at ? -1 : 1));
}

/** Does this receipt still describe its own content? (Receipts are hash-sealed.) */
export function verifyReceipt(receipt: RevertReceipt): boolean {
  const { receipt_hash, ...body } = receipt;
  return sha256(JSON.stringify(body)) === receipt_hash;
}
