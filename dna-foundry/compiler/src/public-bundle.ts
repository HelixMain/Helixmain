/**
 * PUBLIC BUNDLE — the projection a customer-facing agent is allowed to see.
 *
 * A card is a company's whole DNA: strategy, margins, internal policy, owner and
 * staff details live in it too. Until now the public call page built its prompt
 * from that card directly, which meant an anonymous visitor could talk a model
 * into repeating the private layer. This module is the missing boundary.
 *
 * Design rules, in order of importance:
 *
 * 1. WHITELIST, not blacklist. `compilePublicBundle` COPIES the fields it knows
 *    are public. A new private field therefore cannot appear by default; it has
 *    to be added here deliberately, in a commit with a diff someone reviews.
 * 2. The private layer must be UNREACHABLE, not filtered at the edge. The bundle
 *    is a new object; nothing in it is a reference into the card.
 * 3. `omitted` records the paths that were left out (paths only, never values),
 *    so an owner can see what the projection hid without the hidden values
 *    leaking into a log or a receipt.
 * 4. Hashes are the compiler's own (`cardHash` / `actingHash`), so a bundle is
 *    pinned to the exact card it came from and a recompile is detectable.
 *
 * The API signs the bundle and stores it; this file stays pure (no fs, no keys)
 * so it can run in tests, in the CLI, and in a sandbox.
 */
import { canonicalJson, cardHash } from "./business-md";
import { actingHash } from "./card-md";

/** Card roots that are NEVER projected. Used by the leak guard and by tests. */
export const PRIVATE_ROOTS = [
  "strategy",
  "customers",
  "competitors",
  "insights",
  "visual",
  "field_provenance",
  "margins",
  "margin",
  "costs",
  "financials",
  "internal_policy",
  "staff",
  "employees",
  "owner",
  "suppliers",
  "negotiation",
  "notes",
  "appendix",
  "changelog",
  "hash",
] as const;

/** Field names that are private wherever they appear (e.g. offerings[].cost). */
export const PRIVATE_FIELD_NAMES = [
  "cost",
  "cost_price",
  "margin",
  "margin_pct",
  "supplier",
  "internal_note",
  "owner_phone",
  "owner_email",
  "staff_names",
  "payroll",
] as const;

export interface PublicBundle {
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
}

export interface BundleOptions {
  companyId: string;
  bundleVersion?: number;
  now?: string;
}

function pick(obj: any, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!obj || typeof obj !== "object") return out;
  for (const k of keys) if (obj[k] !== undefined) out[k] = obj[k];
  return out;
}

/** Offerings: a customer may know what it costs, never what it costs US. */
function publicOffering(o: any): Record<string, unknown> | null {
  if (!o || typeof o !== "object") return null;
  const out = pick(o, ["name", "kind", "description", "price", "orderable", "dietary", "duration_min"]);
  // `confidence` is extraction internals and `cost` is the private margin side.
  return Object.keys(out).length ? out : null;
}

function publicPolicy(p: any): Record<string, unknown> | null {
  if (!p || typeof p !== "object") return null;
  const rule = p.rule;
  // A policy rule outside the known verdict vocabulary may be free text that
  // says something internal, so it is dropped rather than guessed at.
  const known = rule === "allow" || rule === "deny" || rule === "ask-human" || rule === "escalate";
  if (!known) return null;
  return pick(p, ["topic", "rule"]);
}

/**
 * Build the public projection of a card.
 *
 * Deterministic: the same card and version produce the same bytes and the same
 * hash, which is what makes promotion and demotion auditable.
 */
export function compilePublicBundle(card: any, opts: BundleOptions): PublicBundle {
  const companyId = opts.companyId;
  if (!companyId) throw new Error("companyId is required");

  const identity = pick(card?.identity ?? {}, [
    "name",
    "tagline",
    "elevator_pitch",
    "type",
    "location",
    "phone",
    "timezone",
    "website",
    "review_url",
    "socials",
  ]);
  const voice = pick(card?.voice ?? {}, ["tone", "personality", "sample_phrases", "donts"]);
  const operations = pick(card?.operations ?? {}, ["hours", "channels", "response_sla"]);
  const handoff = pick(card?.handoff ?? {}, ["channel", "open_hours", "after_hours"]);
  const knowledge = Array.isArray(card?.knowledge)
    ? card.knowledge
        .map((k: any) => pick(k, ["title", "ref", "kind"]))
        .filter((k: Record<string, unknown>) => Object.keys(k).length)
    : [];

  const offerings = Array.isArray(card?.offerings)
    ? card.offerings.map(publicOffering).filter(Boolean)
    : [];
  const specials = Array.isArray(card?.specials)
    ? card.specials.map((s: any) => pick(s, ["name", "description", "price", "valid_from", "valid_to"])).filter(
        (s: Record<string, unknown>) => Object.keys(s).length,
      )
    : [];
  const policies = Array.isArray(card?.policies)
    ? card.policies.map(publicPolicy).filter(Boolean)
    : [];
  const policyDonts = Array.isArray(card?.policy_donts) ? card.policy_donts.slice() : [];

  const sections: Record<string, unknown> = {};
  const put = (name: string, value: unknown) => {
    if (Array.isArray(value) ? value.length : value && typeof value === "object" ? Object.keys(value).length : value != null) {
      sections[name] = value;
    }
  };
  put("identity", identity);
  put("voice", voice);
  put("operations", operations);
  put("handoff", handoff);
  put("knowledge", knowledge);
  put("offerings", offerings);
  put("specials", specials);
  put("policies", policies);
  put("policy_donts", policyDonts);

  const omitted = collectPrivatePaths(card);
  const core = {
    schema: "helix.public-bundle/1" as const,
    company_id: companyId,
    bundle_version: opts.bundleVersion ?? 1,
    card_id: String(card?.id ?? card?.card_id ?? ""),
    card_version: Number(card?.version ?? 1),
    card_hash: cardHash(card),
    acting_hash: actingHash(card),
    generated_at: opts.now ?? new Date().toISOString(),
    sections,
    omitted,
  };
  return { ...core, hash: bundleHashOf(core) };
}

/** Hash of everything but `hash` itself — the signature covers the same bytes. */
export function bundleHashOf(bundle: Omit<PublicBundle, "hash"> | PublicBundle): string {
  const { hash: _ignored, ...rest } = bundle as PublicBundle;
  return require$sha(canonicalJson(rest));
}

function require$sha(input: string): string {
  // Local import kept inside the function so the module has no side effects.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createHash } = require("crypto") as typeof import("crypto");
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Every private leaf path in the card, as dotted paths. Paths only, no values. */
export function collectPrivatePaths(card: any, prefix = "", out: string[] = []): string[] {
  if (!card || typeof card !== "object") return out;
  for (const [k, v] of Object.entries(card)) {
    const path = prefix ? `${prefix}.${k}` : k;
    const rootPrivate = PRIVATE_ROOTS.includes(k as any);
    const namePrivate = PRIVATE_FIELD_NAMES.includes(k as any);
    if (rootPrivate || namePrivate) {
      out.push(path);
      continue;
    }
    if (v && typeof v === "object") collectPrivatePaths(v, path, out);
  }
  return out.sort();
}

/** Collect the private leaf VALUES of a card (for the leak guard). */
function privateValues(card: any, prefix = "", out: string[] = []): string[] {
  if (!card || typeof card !== "object") return out;
  for (const [k, v] of Object.entries(card)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (PRIVATE_ROOTS.includes(k as any) || PRIVATE_FIELD_NAMES.includes(k as any)) {
      stringLeaves(v, out);
      continue;
    }
    if (v && typeof v === "object") privateValues(v, path, out);
  }
  return out;
}

function stringLeaves(value: any, out: string[], depth = 0): void {
  if (depth > 6 || out.length > 400) return;
  if (typeof value === "string") {
    const s = value.trim();
    // Short strings ("yes", "2") appear in public text legitimately and cannot
    // be called a leak; 8 chars is the point where a match means something.
    if (s.length >= 8) out.push(s);
    return;
  }
  if (typeof value === "number") {
    if (Number.isFinite(value) && String(value).length >= 4) out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) stringLeaves(v, out, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) stringLeaves(v, out, depth + 1);
  }
}

/**
 * THE LEAK GUARD.
 *
 * Returns every way the bundle could carry private content: a private key that
 * reached `sections`, or a private VALUE that appears anywhere in the bundle
 * (including inside a public string, which is how a "just summarise the strategy"
 * field would leak). An empty array is the only acceptable result before a
 * bundle may be promoted.
 */
export function findLeaks(bundle: PublicBundle, card: any): string[] {
  const leaks: string[] = [];
  const sectionsJson = JSON.stringify(bundle.sections);

  for (const path of PRIVATE_ROOTS.concat(PRIVATE_FIELD_NAMES as any)) {
    const rx = new RegExp(`"${path}"\\s*:`, "i");
    if (rx.test(sectionsJson)) leaks.push(`private key present in sections: ${path}`);
  }

  for (const value of privateValues(card)) {
    if (sectionsJson.includes(value)) {
      leaks.push(`private value present in sections: ${value.slice(0, 12)}… (${value.length} chars)`);
    }
  }

  // The omitted list is path-only by contract: a value in it is a leak.
  for (const path of bundle.omitted) {
    const leaf = path.split(".").pop() || "";
    if (/\s/.test(leaf) || /[:/]/.test(leaf)) leaks.push(`omitted entry is not a plain path: ${path}`);
  }
  return leaks;
}

export interface BundleDiff {
  from_version: number;
  to_version: number;
  added: string[];
  removed: string[];
  changed: { path: string; from: unknown; to: unknown }[];
}

function flatten(obj: any, prefix = "", out: Record<string, unknown> = {}): Record<string, unknown> {
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => flatten(v, `${prefix}[${i}]`, out));
  } else if (obj && typeof obj === "object") {
    for (const [k, v] of Object.entries(obj)) flatten(v, prefix ? `${prefix}.${k}` : k, out);
  } else {
    out[prefix] = obj;
  }
  return out;
}

const BUNDLE_META = new Set(["hash", "generated_at", "bundle_version"]);

/** Field-level diff between two bundle versions (what the owner reviews). */
export function diffBundles(from: PublicBundle, to: PublicBundle): BundleDiff {
  const a = flatten({ sections: from.sections });
  const b = flatten({ sections: to.sections });
  const added: string[] = [];
  const removed: string[] = [];
  const changed: BundleDiff["changed"] = [];
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const top = key.split(".")[1] ?? "";
    if (BUNDLE_META.has(top)) continue;
    const va = a[key];
    const vb = b[key];
    if (va === undefined && vb !== undefined) added.push(key);
    else if (va !== undefined && vb === undefined) removed.push(key);
    else if (JSON.stringify(va) !== JSON.stringify(vb)) changed.push({ path: key, from: va, to: vb });
  }
  return {
    from_version: from.bundle_version,
    to_version: to.bundle_version,
    added: added.sort(),
    removed: removed.sort(),
    changed: changed.sort((x, y) => (x.path < y.path ? -1 : 1)),
  };
}

/**
 * The customer-facing system prompt, built from the BUNDLE ONLY.
 *
 * One function so every door (call page, chat widget, and anything added later)
 * grounds the same way. It never receives a card, so it cannot leak one.
 */
export function bundleSystemPrompt(bundle: PublicBundle, opts: { agentName?: string } = {}): string {
  const s = bundle.sections as Record<string, any>;
  const id = (s.identity ?? {}) as Record<string, any>;
  const name = String(id.name ?? "this business");
  const lines: string[] = [];
  lines.push(`You are the front desk for ${name}. Answer only from the facts below.`);
  lines.push("If something is not covered, say you will pass the question to the team. Never invent prices, hours or policies.");
  if (id.tagline) lines.push(`Tagline: ${id.tagline}`);
  if (id.elevator_pitch) lines.push(`About: ${id.elevator_pitch}`);
  if (id.location) lines.push(`Location: ${id.location}`);
  if (id.phone) lines.push(`Phone: ${id.phone}`);
  if (id.website) lines.push(`Website: ${id.website}`);
  if (s.operations?.hours) lines.push(`Hours: ${s.operations.hours}`);
  const offerings = (s.offerings ?? []) as any[];
  if (offerings.length) {
    lines.push("Offerings:");
    for (const o of offerings.slice(0, 40)) {
      const price = o.price == null ? "" : ` — ${o.price}`;
      lines.push(`- ${o.name}${o.kind ? ` (${o.kind})` : ""}${price}${o.description ? `: ${o.description}` : ""}`);
    }
  }
  for (const sp of (s.specials ?? []) as any[]) {
    lines.push(`- Special: ${sp.name}${sp.price != null ? ` — ${sp.price}` : ""}${sp.description ? `: ${sp.description}` : ""}`);
  }
  const donts = (s.policy_donts ?? []) as string[];
  if (donts.length) {
    lines.push("Hard rules:");
    for (const d of donts) lines.push(`- ${d}`);
  }
  const policies = (s.policies ?? []) as any[];
  if (policies.length) {
    lines.push("Policies:");
    for (const p of policies) lines.push(`- ${p.topic}: ${p.rule}`);
  }
  const voice = (s.voice ?? {}) as Record<string, any>;
  if (Array.isArray(voice.tone) && voice.tone.length) lines.push(`Tone: ${voice.tone.join(", ")}.`);
  if (voice.personality) lines.push(`Personality: ${voice.personality}`);
  if (s.handoff?.channel) lines.push(`Handoff: ${s.handoff.channel}${s.handoff.open_hours ? ` (${s.handoff.open_hours})` : ""}.`);
  return lines.join("\n");
}
