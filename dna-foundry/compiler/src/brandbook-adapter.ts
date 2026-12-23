import { createHash } from "crypto";

/**
 * Brand-book input adapter for the deterministic DNA compiler.
 *
 * Accepts brand-book JSON as bytes (never a server path). Only fields that
 * are actually present are written; missing fields stay null/absent, the
 * adapter never invents values. Every written field carries provenance
 * brandbook:<source> plus the SHA-256 of the exact input bytes, so the same
 * bytes always produce the same card and can be re-audited later.
 *
 * Supported input shape (extra keys are ignored):
 *   { source, name, website, tone, palette, offerings }
 * - tone: string or string[]
 * - palette: string[]; first two entries map to visual.primary_color /
 *   secondary_color (the card visual section has exactly two colour slots)
 * - offerings: string[] or { name, description?, kind?, price? }[]
 *
 * Owner-confirmed fields on a prior card are never overwritten.
 */
export interface BrandBookImportOptions {
  slug: string;
  prior?: any;
}

function isPlainObject(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function cleanString(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s || s.toLowerCase() === "null" || s === "`null`") return null;
  return s;
}

function cleanList(v: unknown): string[] | null {
  const arr = Array.isArray(v) ? v : typeof v === "string" ? [v] : null;
  if (!arr) return null;
  const out = arr.map(cleanString).filter((s): s is string => !!s);
  return out.length ? out : null;
}

function sha256(raw: Uint8Array | string): string {
  return createHash("sha256")
    .update(typeof raw === "string" ? Buffer.from(raw, "utf8") : Buffer.from(raw))
    .digest("hex");
}

function parseRaw(raw: Uint8Array | string): any {
  let text: string;
  if (typeof raw === "string") text = raw;
  else {
    try {
      text = Buffer.from(raw).toString("utf8");
    } catch {
      throw new Error("brand-book input must be UTF-8 JSON bytes");
    }
  }
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("brand-book input is not valid JSON");
  }
  if (!isPlainObject(parsed)) throw new Error("brand-book input must be a JSON object");
  if (Object.keys(parsed).length === 0) throw new Error("brand-book input is empty");
  return parsed;
}

export function importBrandBook(raw: Uint8Array | string, opts: BrandBookImportOptions): any {
  const slug = cleanString(opts?.slug);
  if (!slug) throw new Error("slug is required");
  const book = parseRaw(raw);
  const digest = sha256(raw);
  const prior = isPlainObject(opts.prior) ? opts.prior : undefined;

  const name = cleanString(book.name);
  const priorProv = isPlainObject(prior?.field_provenance) ? prior!.field_provenance : {};
  const nameConfirmed = priorProv["identity.name"]?.state === "owner_confirmed";
  if (!name && !nameConfirmed) throw new Error("brand-book name is required");

  const source = cleanString(book.source) ?? "unknown";
  const sourceTag = `brandbook:${source}`;
  const evidence = {
    sources: [`${sourceTag}#card`, `sha256:${digest}`],
    confidence: 1,
    extractor_agent: "brandbook-import",
    extracted_at: "unknown",
  };

  const oldVersion = Number(prior?.version || 0);
  const version = oldVersion + 1;

  // Start from prior values so a re-import never silently drops earlier work.
  const identity: Record<string, any> = { ...(prior?.identity || {}) };
  const voice: Record<string, any> = { ...(prior?.voice || {}) };
  const visual: Record<string, any> = { ...(prior?.visual || {}) };
  const field_provenance: Record<string, any> = { ...priorProv };
  field_provenance.brandbook_import = evidence;

  // identity.name
  if (name && !nameConfirmed) {
    identity.name = name;
    field_provenance["identity.name"] = evidence;
  } else if (name && identity.name === undefined) {
    identity.name = name;
  }

  // identity.website — leave null/absent when not supplied
  const website = cleanString(book.website);
  if (website && priorProv["identity.website"]?.state !== "owner_confirmed") {
    identity.website = website;
    field_provenance["identity.website"] = evidence;
  }

  // voice.tone — only when supplied
  const tone = cleanList(book.tone);
  if (tone && priorProv["voice.tone"]?.state !== "owner_confirmed") {
    voice.tone = tone;
    field_provenance["voice.tone"] = evidence;
  }

  // visual palette — first two entries only (card has two colour slots)
  const palette = cleanList(book.palette);
  if (palette && priorProv["visual.primary_color"]?.state !== "owner_confirmed") {
    visual.primary_color = palette[0];
    field_provenance["visual.primary_color"] = evidence;
    if (palette[1]) {
      visual.secondary_color = palette[1];
      field_provenance["visual.secondary_color"] = evidence;
    }
  }

  // offerings — normalise names; prices stay null unless explicitly numeric
  let offerings: any[] | undefined;
  if (Array.isArray(book.offerings)) {
    const mapped: any[] = [];
    for (const item of book.offerings) {
      if (typeof item === "string") {
        const n = cleanString(item);
        if (n) mapped.push({ name: n, orderable: false, price: null, confidence: 1 });
      } else if (isPlainObject(item)) {
        const n = cleanString(item.name);
        if (!n) continue;
        const offering: Record<string, any> = { name: n };
        if (cleanString(item.description)) offering.description = cleanString(item.description);
        if (cleanString(item.kind)) offering.kind = cleanString(item.kind);
        offering.orderable = item.orderable === true;
        offering.price =
          typeof item.price === "number" && Number.isFinite(item.price) ? item.price : null;
        offering.confidence = 1;
        mapped.push(offering);
      }
    }
    if (priorProv.offerings?.state !== "owner_confirmed") {
      offerings = mapped.length ? mapped : prior?.offerings || [];
      if (mapped.length) field_provenance.offerings = evidence;
    }
  }

  const card: Record<string, any> = {
    ...(prior || {}),
    id: slug,
    organization_id: slug,
    version,
    previous_version: oldVersion || null,
    ...(prior?.hash ? { previous_hash: String(prior.hash).replace(/^sha256:/, "") } : {}),
    status: "draft",
    created_at: prior?.created_at || cleanString(book.created_at) || "1970-01-01T00:00:00Z",
    identity,
    offerings: offerings ?? (prior?.offerings || []),
    policies: prior?.policies || [],
    operations: prior?.operations || {},
    field_provenance,
  };
  if (Object.keys(voice).length) card.voice = voice;
  if (Object.keys(visual).length) card.visual = visual;
  else if (prior?.visual) card.visual = prior.visual;
  if (prior?.visual === undefined && !Object.keys(visual).length) delete card.visual;

  return card;
}
