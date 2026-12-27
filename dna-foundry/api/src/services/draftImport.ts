import * as fs from "fs/promises";
import * as path from "path";
import { createHash } from "crypto";

export type FieldStatus = "OWNER-CONFIRMED" | "INFERRED" | "PROPOSED" | "UNKNOWN";

export function mayWriteDraft(auth: { companyId?: string; level?: string; via?: string } | undefined,
                              targetCompanyId: string, accountPortfolio: string[] = []): boolean {
  if (!auth || auth.level !== "owner") return false;
  if (auth.companyId === targetCompanyId) return true;
  return auth.via === "session" && accountPortfolio.includes(targetCompanyId);
}

function compareCodePoints(a: string, b: string): number {
  const pa = Array.from(a);
  const pb = Array.from(b);
  const n = Math.min(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const ca = pa[i].codePointAt(0)!;
    const cb = pb[i].codePointAt(0)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
  }
  return pa.length === pb.length ? 0 : pa.length < pb.length ? -1 : 1;
}

export function canonicalJson(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number in canonical payload");
    // JS JSON.stringify already emits -0 as 0 and integral floats as integers.
    // Keep the equivalent normalization explicit so all writers share the rule.
    if (Object.is(value, -0)) return "0";
    if (Number.isFinite(value) && Number.isInteger(value)) return JSON.stringify(value);
    return JSON.stringify(value);
  }
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).sort(compareCodePoints).map(k => JSON.stringify(k) + ":" + canonicalJson(obj[k])).join(",") + "}";
}

const RESERVED_PAYLOAD_KEYS = ["canonical_payload", "field_provenance", "id", "import_source_payload",
  "organization_id", "previous_hash", "previous_version", "record_hash", "source_sha256", "status", "version"];

function digest(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function acquireImportLock(lockPath: string, waitMs = 5000): Promise<() => Promise<void>> {
  const deadline = Date.now() + waitMs;
  while (true) {
    try {
      await fs.mkdir(lockPath, { mode: 0o700 });
      await fs.writeFile(path.join(lockPath, "owner"), `${process.pid}\n`, { mode: 0o600 });
      return async () => { await fs.unlink(path.join(lockPath, "owner")); await fs.rmdir(lockPath); };
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new Error("another draft import holds the company lock; retry later");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}

function leaves(value: unknown, prefix = ""): Array<[string, unknown]> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    return entries.flatMap(([key, child]) => leaves(child, prefix ? `${prefix}.${key}` : key));
  }
  if (Array.isArray(value)) return value.flatMap((child, i) => leaves(child, `${prefix}[${i}]`));
  return [[prefix, value]];
}

export function validateFieldProvenance(payload: Record<string, unknown>, provenance: Record<string, any>): string | null {
  for (const [fieldPath, value] of leaves(payload)) {
    const p = provenance[fieldPath];
    if (!p || p.value !== value) return `field provenance missing or value mismatch: ${fieldPath}`;
    if (!["OWNER-CONFIRMED", "INFERRED", "PROPOSED", "UNKNOWN"].includes(p.status)) return `invalid status: ${fieldPath}`;
    if (typeof p.source_ref !== "string" || !p.source_ref || typeof p.captured_at_utc !== "string" || !p.captured_at_utc) return `source and UTC capture time required: ${fieldPath}`;
    if (typeof p.confidence !== "number" || p.confidence < 0 || p.confidence > 1) return `confidence out of range: ${fieldPath}`;
    if (value === null && p.status !== "UNKNOWN") return `null fields must have UNKNOWN status: ${fieldPath}`;
    if (p.status === "OWNER-CONFIRMED" && (p.confidence !== 1 || !p.confirmed_by || !p.confirmed_role || !p.confirmed_at_utc || !p.confirmation_evidence)) return `owner confirmation evidence incomplete: ${fieldPath}`;
    if (p.status === "INFERRED" && p.confidence >= 1) return `inferred confidence must be below 1: ${fieldPath}`;
  }
  return null;
}

export async function importCanonicalDraft(input: {
  companiesRoot: string; companyId: string; sourceMarkdown: string;
  payload: Record<string, unknown>; fieldProvenance: Record<string, any>;
}): Promise<{ ok: boolean; error?: string; conflict?: boolean; unchanged?: boolean; card?: any }> {
  const { companiesRoot, companyId, sourceMarkdown } = input;
  const payload = normalizeCanonicalNumbers(input.payload);
  const fieldProvenance = normalizeCanonicalNumbers(input.fieldProvenance);
  if (!companyId || /[\/\\]/.test(companyId) || companyId.includes("..")) return { ok: false, error: "invalid company id" };
  if (typeof sourceMarkdown !== "string" || !/^\s*#.*DRAFT/im.test(sourceMarkdown)) return { ok: false, error: "source must be marked DRAFT" };
  const reserved = Object.keys(payload).filter(key => RESERVED_PAYLOAD_KEYS.includes(key)).sort();
  if (reserved.length) return { ok: false, error: `canonical payload uses reserved envelope field(s): ${reserved.join(", ")}` };
  const provenanceError = validateFieldProvenance(payload, fieldProvenance);
  if (provenanceError) return { ok: false, error: provenanceError };
  const dir = path.join(companiesRoot, companyId);
  await fs.mkdir(dir, { recursive: true });
  const cardPath = path.join(dir, "card.json");
  const sourceHash = digest(sourceMarkdown);
  let release: (() => Promise<void>) | undefined;
  try {
    release = await acquireImportLock(path.join(dir, ".draft-import.lock"));
  } catch (error: any) {
    return { ok: false, conflict: true, error: error?.message || "draft import lock unavailable" };
  }
  try {
  let prior: any = null;
  try { prior = JSON.parse(await fs.readFile(cardPath, "utf8")); } catch {}
  if (prior && prior.canonical_payload && typeof prior.record_hash === "string"
      && digest(canonicalJson(prior.canonical_payload)) !== prior.record_hash) {
    return { ok: false, error: "existing card record hash mismatch" };
  }
  if (prior?.source_sha256 === sourceHash && canonicalJson(prior.import_source_payload) === canonicalJson(payload)) {
    return { ok: true, unchanged: true, card: prior };
  }
  const version = Number(prior?.version || 0) + 1;
  const canonicalPayload: any = {
    ...payload, id: companyId, organization_id: companyId, version,
    previous_version: prior?.version ?? null, previous_hash: prior?.record_hash ?? null,
    status: "draft", source_sha256: sourceHash, field_provenance: fieldProvenance,
  };
  const envelope: any = { ...canonicalPayload, canonical_payload: canonicalPayload, source_sha256: sourceHash, import_source_payload: payload };
  envelope.record_hash = digest(canonicalJson(canonicalPayload));
  const temp = path.join(dir, `.card.json.${process.pid}.${version}.tmp`);
  await fs.writeFile(temp, JSON.stringify(envelope, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(temp, cardPath);
  return { ok: true, unchanged: false, card: envelope };
  } finally {
    await release();
  }
}

function normalizeCanonicalNumbers<T>(value: T): T {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number in canonical payload");
    return (Object.is(value, -0) ? 0 : value) as T;
  }
  if (Array.isArray(value)) return value.map(normalizeCanonicalNumbers) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalizeCanonicalNumbers(child)])) as T;
  }
  return value;
}
