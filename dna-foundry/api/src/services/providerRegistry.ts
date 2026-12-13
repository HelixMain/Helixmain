/**
 * Per-tenant provider registry. Same JSON shape as infra/provider_registry.py:
 * tenant aspect → tenant providers.json → account file → shipped defaults.
 * Registry files carry credential_ref only. This module never returns a secret.
 */
import * as fs from "fs";
import * as path from "path";

export const REGISTRY_SCHEMA = "helix.provider-registry/1";

const REF_RE = /^(env:[A-Z_][A-Z0-9_]*|secret:\/\/[A-Za-z0-9_./:-]+|derived:[a-z0-9-]+)$/;
const RAW_SECRET_RE = /(sk-[A-Za-z0-9]|nsec1|-----BEGIN)/;
const FORBIDDEN_KEYS = new Set([
  "api_key", "apikey", "apiKey", "secret", "token", "password",
  "nsec", "keys", "private_key", "access_token", "seckey",
]);

export interface ProviderSlot {
  role: string;
  adapter: string;
  base_url: string | null;
  model: string | null;
  tier: string | null;
  fallback: string[];
  credential_ref: string | null;
  source: string;
  tenant: string | null;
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

function secretsPath(): string | null {
  const raw = process.env.HELIX_SECRETS_FILE;
  if (raw !== undefined && raw.trim() === "") return null;
  return raw && raw.trim() ? raw : "/etc/helix/secrets.json";
}

export class RegistryError extends Error {}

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
  if (typeof schema === "string" && schema !== REGISTRY_SCHEMA) {
    throw new RegistryError(`${file} schema ${schema} is not ${REGISTRY_SCHEMA}`);
  }
  return doc;
}

function readOptional(file: string | null): Record<string, Json> | null {
  if (!file || !fs.existsSync(file)) return null;
  return readDoc(file);
}

function checkRef(ref: Json, where: string): void {
  if (ref === null || ref === undefined) return;
  if (typeof ref !== "string" || !REF_RE.test(ref)) {
    throw new RegistryError(`${where} credential_ref is not env:, secret://, or derived:`);
  }
}

function asRecord(value: Json | undefined): Record<string, Json> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value;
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
      merged = { ...(merged ?? {}), ...slot };
      checkRef(merged.credential_ref ?? null, `${layer.name}.${role}`);
      source = layer.name;
    }
    if (layer.name === "tenant" && aspect) {
      const scopes = asRecord(layer.doc.scopes);
      const aspectDoc = scopes ? asRecord(scopes[aspect]) : null;
      const scoped = aspectDoc ? asRecord(aspectDoc[role]) : null;
      if (scoped) {
        merged = { ...(merged ?? {}), ...scoped };
        checkRef(merged.credential_ref ?? null, `tenant-aspect.${aspect}.${role}`);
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
  const fallback = Array.isArray(merged.fallback)
    ? merged.fallback.filter((item): item is string => typeof item === "string")
    : [];
  return {
    role,
    adapter: merged.adapter,
    base_url: typeof merged.base_url === "string" ? merged.base_url : null,
    model,
    tier,
    fallback,
    credential_ref: typeof merged.credential_ref === "string" ? merged.credential_ref : null,
    source,
    tenant: tenant ?? null,
  };
}

export function hasCredential(ref: string | null): boolean {
  if (!ref) return false;
  if (ref.startsWith("env:")) return Boolean(process.env[ref.slice(4)]);
  if (ref.startsWith("secret://")) {
    const file = secretsPath();
    if (!file || !fs.existsSync(file)) return false;
    try {
      const blob = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
      return typeof blob[ref] === "string" && blob[ref] !== "";
    } catch {
      return false;
    }
  }
  return false;
}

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
      fallback: slot.fallback,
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
