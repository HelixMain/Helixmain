/**
 * Per-tenant provider registry. Same JSON shape as infra/provider_registry.py:
 * tenant aspect → tenant providers.json → account file → shipped defaults.
 * Registry files carry credential_ref only. This module never returns a secret.
 */
import * as fs from "fs";
import { hasSecretRef, resolveSecretRef, SecretStoreError } from "./secretStore";
import * as path from "path";

export const REGISTRY_SCHEMA = "helix.provider-registry/1";

/** A registry document we cannot honour: malformed, secret-bearing, or unknown. */
export class RegistryError extends Error {}

// `#` because a secret reference names an item inside a store:
// secret://llm/deepseek#api_key. Rejecting it pushes a reader towards inventing an
// env-var translation, which is the bug the form exists to prevent.
const REF_RE = /^(env:[A-Z_][A-Z0-9_]*|secret:\/\/[A-Za-z0-9_./:#-]+|derived:[a-z0-9-]+|file:\/.*)$/;

/** The roles this contract knows. Closed on purpose: a typo would otherwise be a
 *  silently unused slot, and the caller would fall back to defaults the owner did
 *  not choose. agent-os/contracts/provider-registry.md is the source. */
export const ROLES = [
  "llm", "image", "video", "jingle", "speech_tts", "speech_stt",
  "embeddings", "memory", "telephony", "web",
] as const;

const DOC_KEYS = new Set(["schema", "tenant", "providers", "scopes", "subscriptions", "memory", "notes"]);
const SLOT_KEYS = new Set([
  "adapter", "kind", "base_url", "model", "tier", "tiers", "fallback",
  "credential_ref", "relays", "bridge", "enabled", "capabilities",
  "max_output_tokens", "timeout_sec", "health",
]);
const HEALTH_KEYS = new Set(["path", "method", "expect_status", "auth"]);
const FALLBACK_KEYS = new Set(["model", "enabled", "capabilities", "tier"]);
const SUBSCRIPTION_KEYS = new Set(["id", "label", "price_usd", "credential_ref", "enabled"]);
const MEMORY_KEYS = new Set(["scope", "namespace", "retention", "adapter"]);
const RETENTION_RE = /^(keep|session|ttl:[1-9][0-9]*[smhd])$/;
const RAW_SECRET_RE = /(sk-[A-Za-z0-9]|nsec1|-----BEGIN)/;
const FORBIDDEN_KEYS = new Set([
  "api_key", "apikey", "apiKey", "secret", "token", "password",
  "nsec", "keys", "private_key", "access_token", "seckey",
]);

export interface FallbackEntry {
  model: string;
  enabled: boolean;
  capabilities: string[] | null;
  tier: string | null;
}

export interface ProviderHealth {
  path: string;
  method: "GET" | "HEAD";
  expect_status: number[];
  auth: "bearer" | "none";
}

export interface MemorySection {
  scope: "private" | "public";
  namespace: string;
  retention: string;
  adapter: string | null;
  source: string;
}

export interface ProviderSlot {
  role: string;
  adapter: string;
  base_url: string | null;
  model: string | null;
  tier: string | null;
  fallback: FallbackEntry[];
  /** tier -> model, in declaration order (the promotion order). */
  tiers: Record<string, string>;
  credential_ref: string | null;
  /** False means the slot is deliberately off: selection skips it. */
  enabled: boolean;
  /** null = no restriction; [] = serves nothing. */
  capabilities: string[] | null;
  max_output_tokens: number | null;
  timeout_sec: number | null;
  health: ProviderHealth | null;
  source: string;
  tenant: string | null;
}

export class SelectionError extends RegistryError {
  constructor(
    readonly code: "PORT_UNSUPPORTED_CAPABILITY" | "PORT_PROVIDER_ERROR",
    message: string,
    readonly role: string,
    readonly capability: string | null,
    readonly skipped: Array<{ model: string | null; reason: string; declared?: string[] }>,
  ) {
    super(message);
    // Set explicitly: a minifier or a subclass rename must not break a caller that
    // checks the name, and the gateway re-throws refusals by name.
    this.name = "SelectionError";
  }
}

export interface SubscriptionView {
  id: string | null;
  label: string | null;
  price_usd: number | null;
  credential_ref: string | null;
  enabled: true;
  hasCredential: boolean;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

function defaultsPath(): string {
  const override = process.env.HELIX_PROVIDER_REGISTRY_DEFAULTS?.trim();
  if (override) return override;
  return path.resolve(__dirname, "../../../../agent-os/contracts/provider-registry.defaults.json");
}

function accountPath(): string | null {
  const raw = process.env.HELIX_PROVIDER_REGISTRY;
  if (raw !== undefined && raw.trim() === "") return null;
  return raw && raw.trim() ? raw : "/etc/helix/provider-registry.json";
}

function companiesDir(): string {
  return process.env.HELIX_COMPANIES
    || process.env.HELIX_COMPANIES_DIR
    || "/etc/helix/companies";
}

// Encrypted store only (owner decision 2026-12-14). The legacy plaintext
// HELIX_SECRETS_FILE / /etc/helix/secrets.json is NEVER read as a fallback.
function secretsPath(): string | null {
  const raw = process.env.HELIX_SECRETS_ENC_FILE;
  if (raw !== undefined && raw.trim() === "") return null;
  return raw && raw.trim() ? raw : "/etc/helix/secrets.enc.json";
}

function rejectRawSecrets(node: Json, where: string): void {
  if (Array.isArray(node)) {
    for (const item of node) rejectRawSecrets(item, where);
    return;
  }
  if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new RegistryError(`${where} contains ${key}; registry files take credential_ref only`);
      }
      rejectRawSecrets(value, where);
    }
    return;
  }
  if (typeof node === "string" && RAW_SECRET_RE.test(node)) {
    throw new RegistryError(`${where} contains a raw secret; use a credential_ref`);
  }
}

function readDoc(file: string): Record<string, Json> {
  let doc: Json;
  try {
    doc = JSON.parse(fs.readFileSync(file, "utf8")) as Json;
  } catch (err) {
    throw new RegistryError(`${file} is not readable registry JSON`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new RegistryError(`${file} must be a JSON object`);
  }
  rejectRawSecrets(doc, file);
  const schema = doc.schema;
  if (schema === undefined) {
    throw new RegistryError(`${file} is missing \`schema\`; a registry document must say it is ${REGISTRY_SCHEMA}`);
  }
  if (schema !== REGISTRY_SCHEMA) {
    throw new RegistryError(`${file} schema ${String(schema)} is not ${REGISTRY_SCHEMA}`);
  }
  if (doc.tenant !== undefined && doc.tenant !== null && typeof doc.tenant !== "string") {
    throw new RegistryError(`${file} tenant must be a company id string or null, not ${typeof doc.tenant}`);
  }
  const unknown = Object.keys(doc).filter((k) => !DOC_KEYS.has(k));
  if (unknown.length) {
    // Fail closed: ignoring a field we do not understand is how `enabled: false`
    // or `scope: "private"` gets read as its opposite.
    throw new RegistryError(`${file} has unknown top-level fields: ${unknown.join(", ")}`);
  }
  const providers = asRecord(doc.providers);
  for (const role of Object.keys(providers ?? {})) {
    if (!(ROLES as readonly string[]).includes(role)) {
      throw new RegistryError(`${file} names unknown role ${role}; known roles: ${ROLES.join(", ")}`);
    }
  }
  // scopes is {aspect: {role: slot}}, two levels. The one-level form is refused
  // rather than left silently inert, which is what a shape mismatch becomes when
  // nobody validates it.
  const scopes = doc.scopes;
  if (scopes !== undefined && scopes !== null) {
    const aspects = asRecord(scopes);
    if (!aspects) throw new RegistryError(`${file} scopes must be an object of aspects`);
    for (const [aspect, roles] of Object.entries(aspects)) {
      const roleMap = asRecord(roles);
      if (!roleMap) throw new RegistryError(`${file} scopes.${aspect} must be an object of roles`);
      for (const role of Object.keys(roleMap)) {
        if (!(ROLES as readonly string[]).includes(role)) {
          throw new RegistryError(
            `${file} scopes.${aspect} names unknown role ${role}; scopes is {aspect: {role: slot}}, not {role: slot}`,
          );
        }
      }
    }
  }
  return doc;
}

function readOptional(file: string | null): Record<string, Json> | null {
  if (!file || !fs.existsSync(file)) return null;
  return readDoc(file);
}

/** Both spellings, one meaning: the object form ({kind, name|path}) is what
 *  helix-agent emits, the string form is canonical here. Normalise on read so
 *  nothing downstream has to know there are two. */
export function normalizeRef(ref: Json | undefined, where: string): string | null {
  if (ref === null || ref === undefined) return null;
  if (typeof ref === "string") {
    if (!REF_RE.test(ref)) throw new RegistryError(`${where} credential_ref is not env:, file:, secret://, or derived:`);
    return ref;
  }
  const rec = asRecord(ref as Json);
  if (!rec) throw new RegistryError(`${where} credential_ref must be a string or an object`);
  const unknown = Object.keys(rec).filter((k) => !["kind", "name", "path", "id"].includes(k));
  if (unknown.length) throw new RegistryError(`${where} credential_ref has unknown fields: ${unknown.join(", ")}`);
  const kind = rec.kind;
  if (kind === "env") {
    if (typeof rec.name !== "string") throw new RegistryError(`${where} credential_ref kind=env needs name`);
    return `env:${rec.name}`;
  }
  if (kind === "file") {
    if (typeof rec.path !== "string" || !rec.path) throw new RegistryError(`${where} credential_ref kind=file needs path`);
    return `file:${rec.path}`;
  }
  if (kind === "derived") {
    // `id`, not `name`: a derived credential is not an environment variable, and
    // accepting `name` is how a secret:// reference gets reinterpreted by accident.
    if (typeof rec.id !== "string" || !rec.id) {
      throw new RegistryError(`${where} credential_ref kind=derived needs id (not name)`);
    }
    return `derived:${rec.id}`;
  }
  throw new RegistryError(`${where} credential_ref kind ${String(kind)} is not env, file, or derived`);
}

function checkRef(ref: Json, where: string): void {
  normalizeRef(ref, where);
}

function asRecord(value: Json | undefined): Record<string, Json> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value;
}

/** Merge one layer's slot onto what we have, refusing anything we cannot honour. */
function mergeSlot(base: Record<string, Json> | null, slot: Record<string, Json>, where: string): Record<string, Json> {
  const unknown = Object.keys(slot).filter((k) => !SLOT_KEYS.has(k));
  if (unknown.length) {
    throw new RegistryError(`${where} has unknown slot fields: ${unknown.join(", ")}`);
  }
  const overlay: Record<string, Json> = { ...slot };
  if (overlay.credential_ref !== undefined) {
    overlay.credential_ref = normalizeRef(overlay.credential_ref, where);
  }
  const kind = overlay.kind;
  delete overlay.kind;
  if (kind !== undefined) {
    // One slot naming both is a contradiction; a higher layer naming `kind` over an
    // inherited `adapter` is an override, which is what layering is for.
    if (slot.adapter !== undefined && slot.adapter !== kind) {
      throw new RegistryError(`${where} names both adapter=${String(slot.adapter)} and kind=${String(kind)}; pick one`);
    }
    overlay.adapter = kind;
  }
  const merged: Record<string, Json> = { ...(base ?? {}), ...overlay };
  checkRef(merged.credential_ref ?? null, where);
  if (typeof merged.adapter !== "string" || !merged.adapter) {
    throw new RegistryError(`${where} is missing adapter`);
  }
  for (const key of ["model", "base_url", "adapter"] as const) {
    const value = merged[key];
    if (value !== undefined && value !== null && typeof value !== "string") {
      throw new RegistryError(`${where} ${key} must be a string`);
    }
  }
  const tiers = merged.tiers;
  if (tiers !== undefined && tiers !== null) {
    const rec = asRecord(tiers);
    if (!rec || Object.values(rec).some((v) => typeof v !== "string")) {
      throw new RegistryError(`${where} tiers must be an object of {tier: model}, not a list`);
    }
  }
  for (const key of ["max_output_tokens", "timeout_sec"] as const) {
    const value = merged[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== "number" || value <= 0) {
      throw new RegistryError(`${where} ${key} must be a positive number`);
    }
  }
  const caps = merged.capabilities;
  if (caps !== undefined && caps !== null) {
    if (!Array.isArray(caps) || caps.some((c) => typeof c !== "string")) {
      throw new RegistryError(`${where} capabilities must be a list of names`);
    }
  }
  if (merged.health !== undefined && merged.health !== null) normalizeHealth(merged.health, where);
  return merged;
}

function normalizeHealth(value: Json, where: string): ProviderHealth | null {
  if (value === null || value === undefined) return null;
  const rec = asRecord(value);
  if (!rec) throw new RegistryError(`${where} health must be an object`);
  const unknown = Object.keys(rec).filter((k) => !HEALTH_KEYS.has(k));
  if (unknown.length) throw new RegistryError(`${where} health has unknown fields: ${unknown.join(", ")}`);
  if (typeof rec.path !== "string" || !rec.path.startsWith("/")) {
    throw new RegistryError(`${where} health.path must start with /`);
  }
  const method = rec.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") throw new RegistryError(`${where} health.method must be GET or HEAD`);
  const raw = rec.expect_status;
  const expect = raw === undefined || raw === null ? [200, 201, 204] : Array.isArray(raw) ? raw : [raw];
  if (!expect.length || expect.some((v) => typeof v !== "number" || v < 100 || v > 599)) {
    throw new RegistryError(`${where} health.expect_status must be an HTTP status or a list of them`);
  }
  const auth = rec.auth ?? "bearer";
  if (auth !== "bearer" && auth !== "none") throw new RegistryError(`${where} health.auth must be bearer or none`);
  return { path: rec.path, method, expect_status: expect as number[], auth };
}

export function loadLayers(tenant?: string): Array<{ name: string; doc: Record<string, Json> }> {
  const layers: Array<{ name: string; doc: Record<string, Json> }> = [
    { name: "defaults", doc: readDoc(defaultsPath()) },
  ];
  const account = readOptional(accountPath());
  if (account) layers.push({ name: "account", doc: account });
  if (tenant) {
    const tenantDoc = readOptional(path.join(companiesDir(), tenant, "providers.json"));
    if (tenantDoc) layers.push({ name: "tenant", doc: tenantDoc });
  }
  return layers;
}

export function resolveSlot(role: string, tenant?: string, aspect?: string): ProviderSlot {
  let merged: Record<string, Json> | null = null;
  let source = "defaults";
  for (const layer of loadLayers(tenant)) {
    const providers = asRecord(layer.doc.providers);
    const slot = providers ? asRecord(providers[role]) : null;
    if (slot) {
      merged = mergeSlot(merged, slot, `${layer.name}.${role}`);
      source = layer.name;
    }
    if (layer.name === "tenant" && aspect) {
      const scopes = asRecord(layer.doc.scopes);
      const aspectDoc = scopes ? asRecord(scopes[aspect]) : null;
      const scoped = aspectDoc ? asRecord(aspectDoc[role]) : null;
      if (scoped) {
        merged = mergeSlot(merged, scoped, `tenant-aspect.${aspect}.${role}`);
        source = "tenant-aspect";
      }
    }
  }
  if (!merged || typeof merged.adapter !== "string" || !merged.adapter) {
    throw new RegistryError(`no registry entry for role ${role}`);
  }
  let model = typeof merged.model === "string" ? merged.model : null;
  const tier = typeof merged.tier === "string" ? merged.tier : null;
  const tiers = asRecord(merged.tiers);
  if (tier) {
    const picked = tiers?.[tier];
    if (typeof picked !== "string") {
      throw new RegistryError(`role ${role} tier ${tier} is not in tiers`);
    }
    model = picked;
  }
  return {
    role,
    adapter: merged.adapter as string,
    base_url: typeof merged.base_url === "string" ? merged.base_url : null,
    model,
    tier,
    fallback: normalizeFallback(merged.fallback, `role ${role}`),
    tiers: (asRecord(merged.tiers) ?? {}) as Record<string, string>,
    credential_ref: typeof merged.credential_ref === "string" ? merged.credential_ref : null,
    enabled: merged.enabled !== false,
    capabilities: Array.isArray(merged.capabilities) ? (merged.capabilities as string[]) : null,
    max_output_tokens: typeof merged.max_output_tokens === "number" ? merged.max_output_tokens : null,
    timeout_sec: typeof merged.timeout_sec === "number" ? merged.timeout_sec : null,
    health: normalizeHealth(merged.health ?? null, `role ${role}`),
    source,
    tenant: tenant ?? null,
  };
}

export function normalizeFallback(entries: Json | undefined, where: string): FallbackEntry[] {
  if (entries === undefined || entries === null) return [];
  if (!Array.isArray(entries)) throw new RegistryError(`${where} fallback must be a list`);
  const out: FallbackEntry[] = [];
  for (const item of entries) {
    if (typeof item === "string") {
      if (!item) throw new RegistryError(`${where} fallback entries cannot be empty`);
      out.push({ model: item, enabled: true, capabilities: null, tier: null });
      continue;
    }
    const rec = asRecord(item);
    if (!rec) throw new RegistryError(`${where} fallback entries must be strings or objects`);
    const unknown = Object.keys(rec).filter((k) => !FALLBACK_KEYS.has(k));
    if (unknown.length) throw new RegistryError(`${where} fallback entry has unsupported fields ${unknown.join(", ")}`);
    if (typeof rec.model !== "string" || !rec.model) throw new RegistryError(`${where} fallback object needs a model`);
    const caps = rec.capabilities;
    if (caps !== undefined && caps !== null && (!Array.isArray(caps) || caps.some((c) => typeof c !== "string"))) {
      throw new RegistryError(`${where} fallback capabilities must be a list of names`);
    }
    out.push({
      model: rec.model,
      enabled: rec.enabled !== false,
      capabilities: Array.isArray(caps) ? (caps as string[]) : null,
      tier: typeof rec.tier === "string" ? rec.tier : null,
    });
  }
  return out;
}

/** Roles this runtime can actually serve. The contract's role list is a
 *  vocabulary; what one binary serves is a property of that binary, so a shared
 *  account file may name `image` while this runtime only does `llm`. Those are
 *  carried at load and refused here, at selection. */
export function servedRoles(): string[] {
  const raw = (process.env.HELIX_SERVED_ROLES ?? "").trim();
  if (!raw) return [...ROLES];
  return raw.split(",").map((s) => s.trim()).filter(Boolean);
}

export function roleIsServed(role: string): boolean {
  return servedRoles().includes(role);
}

/** First candidate that is enabled AND declares the capability, or a refusal. */
export function selectSlot(
  role: string,
  tenant?: string,
  capability?: string,
  aspect?: string,
): ProviderSlot & { chosen: "primary" | "fallback"; skipped: Array<{ model: string | null; reason: string; declared?: string[] }> } {
  if (!roleIsServed(role)) {
    throw new SelectionError(
      "PORT_UNSUPPORTED_CAPABILITY",
      `role ${role} is known but not served by this runtime (serving: ${servedRoles().join(", ")})`,
      role,
      capability ?? null,
      [],
    );
  }
  const slot = resolveSlot(role, tenant, aspect);
  const candidates: Array<{ model: string | null; enabled: boolean; capabilities: string[] | null; kind: "primary" | "fallback" }> = [
    { model: slot.model, enabled: slot.enabled, capabilities: slot.capabilities, kind: "primary" },
    ...slot.fallback.map((f) => ({
      model: f.model,
      enabled: f.enabled,
      capabilities: f.capabilities,
      kind: "fallback" as const,
    })),
  ];
  const skipped: Array<{ model: string | null; reason: string; declared?: string[] }> = [];
  for (const candidate of candidates) {
    if (!candidate.enabled) {
      skipped.push({ model: candidate.model, reason: "disabled" });
      continue;
    }
    if (capability && candidate.capabilities && !candidate.capabilities.includes(capability)) {
      skipped.push({ model: candidate.model, reason: "capability_missing", declared: candidate.capabilities });
      continue;
    }
    return { ...slot, model: candidate.model, chosen: candidate.kind, skipped };
  }
  if (capability) {
    throw new SelectionError(
      "PORT_UNSUPPORTED_CAPABILITY",
      `role ${role} has no enabled candidate for capability ${capability}`,
      role,
      capability,
      skipped,
    );
  }
  throw new SelectionError("PORT_PROVIDER_ERROR", `role ${role} has no enabled candidate`, role, null, skipped);
}

/** Where a company may keep memory, or null when it never configured one. */
export function memorySection(tenant?: string): MemorySection | null {
  let chosen: Json | undefined;
  let source = "";
  for (const layer of loadLayers(tenant)) {
    if ("memory" in layer.doc) {
      chosen = layer.doc.memory;
      source = layer.name;
    }
  }
  if (chosen === undefined) return null;
  const rec = asRecord(chosen);
  if (!rec) throw new RegistryError("memory must be an object");
  const unknown = Object.keys(rec).filter((k) => !MEMORY_KEYS.has(k));
  if (unknown.length) throw new RegistryError(`memory has unknown fields: ${unknown.join(", ")}`);
  if (rec.scope !== "private" && rec.scope !== "public") {
    throw new RegistryError("memory.scope must be private or public");
  }
  if (typeof rec.namespace !== "string" || !rec.namespace || rec.namespace.length > 128) {
    throw new RegistryError("memory.namespace must be a non-empty string (max 128)");
  }
  const retention = rec.retention ?? "keep";
  if (typeof retention !== "string" || !RETENTION_RE.test(retention)) {
    throw new RegistryError("memory.retention must be keep, session, or ttl:N[s|m|h|d]");
  }
  if (rec.adapter !== undefined && rec.adapter !== null && typeof rec.adapter !== "string") {
    throw new RegistryError("memory.adapter must be a string");
  }
  return {
    scope: rec.scope,
    namespace: rec.namespace,
    retention,
    adapter: typeof rec.adapter === "string" ? rec.adapter : null,
    source,
  };
}

export function hasCredential(ref: string | null): boolean {
  if (!ref) return false;
  if (ref.startsWith("env:")) return Boolean(process.env[ref.slice(4)]);
  if (ref.startsWith("secret://")) return hasSecretRef(ref);
  return false;
}

/** Resolve a credential ref to its value (in memory only). A secret:// ref
 *  whose encrypted store cannot be read refuses with a NAMED error naming
 *  the ref only — never a value, never a plaintext fallback, never a
 *  silently chosen default provider. */
export function resolveCredential(ref: string | null): string {
  if (!ref) throw new RegistryError("credential_ref is empty; refusing to pick a default provider");
  if (ref.startsWith("env:")) { const v = process.env[ref.slice(4)]; if (!v) throw new RegistryError(`credential ref ${ref} did not resolve`); return v; }
  if (ref.startsWith("secret://")) {
    try { return resolveSecretRef(ref); }
    catch (e) { if (e instanceof SecretStoreError) throw new RegistryError(e.message); throw e; }
  }
  throw new RegistryError(`credential ref ${ref} is not resolvable from the encrypted store`);
}
export { secretsPath as _encryptedSecretsPath };

export function activeSubscriptions(tenant?: string): SubscriptionView[] {
  let chosen: Json[] | null = null;
  for (const layer of loadLayers(tenant)) {
    if ("subscriptions" in layer.doc) {
      const subs = layer.doc.subscriptions;
      if (!Array.isArray(subs)) throw new RegistryError("subscriptions must be a list");
      chosen = subs;
    }
  }
  const out: SubscriptionView[] = [];
  for (const item of chosen ?? []) {
    const rec = asRecord(item);
    if (!rec) throw new RegistryError("subscription entries must be objects");
    checkRef(rec.credential_ref ?? null, `subscription ${String(rec.id)}`);
    if (rec.enabled === false) continue;
    const ref = typeof rec.credential_ref === "string" ? rec.credential_ref : null;
    out.push({
      id: typeof rec.id === "string" ? rec.id : null,
      label: typeof rec.label === "string" ? rec.label : null,
      price_usd: typeof rec.price_usd === "number" ? rec.price_usd : null,
      credential_ref: ref,
      enabled: true,
      hasCredential: hasCredential(ref),
    });
  }
  return out;
}

export function publicRegistry(tenant?: string) {
  const defaults = readDoc(defaultsPath());
  const providersDoc = asRecord(defaults.providers) ?? {};
  const roles = new Set(Object.keys(providersDoc));
  for (const layer of loadLayers(tenant)) {
    const providers = asRecord(layer.doc.providers);
    if (providers) for (const role of Object.keys(providers)) roles.add(role);
  }
  const providers: Record<string, unknown> = {};
  for (const role of roles) {
    const slot = resolveSlot(role, tenant);
    providers[role] = {
      adapter: slot.adapter,
      base_url: slot.base_url,
      model: slot.model,
      // Names for a dashboard, detail for a caller that needs the flags: a view
      // that silently drops `enabled: false` on a fallback is a view that lies.
      fallback: slot.fallback.map((f) => f.model),
      fallback_detail: slot.fallback,
      enabled: slot.enabled,
      capabilities: slot.capabilities,
      max_output_tokens: slot.max_output_tokens,
      timeout_sec: slot.timeout_sec,
      health: slot.health,
      credential_ref: slot.credential_ref,
      hasCredential: hasCredential(slot.credential_ref),
      source: slot.source,
    };
  }
  return {
    schema: REGISTRY_SCHEMA,
    tenant: tenant ?? null,
    providers,
    subscriptions: activeSubscriptions(tenant),
  };
}
