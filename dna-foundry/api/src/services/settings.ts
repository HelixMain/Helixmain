/**
 * Runtime settings — the default provider/model, plus a credential REFERENCE per
 * provider. Never a credential value: this file is backed up, copied between hosts
 * and read by a dashboard, so a literal key here is a key in every one of those
 * places forever.
 *
 * A reference is `env:NAME`, `file:/abs/path[#dotted.path]`, `vault:item#field` or
 * `kms:key-id` (see services/credentials.ts). Resolution happens at call time.
 *
 * Stored 0600 at /etc/helix/settings.json. Environment variables remain the fallback,
 * so existing deployments keep working. A legacy file that still holds literal keys
 * is NOT used: those providers are reported as `legacy` in the public view and the
 * operator runs infra/migrate-settings-keys.py to move the values behind a reference.
 * Refusing is the point — a value we silently read is a value that stays in the file.
 */
import * as fs from "fs/promises";
import * as path from "path";
import { publicRegistry, resolveSlot } from "./providerRegistry";
import {
  CredentialRefError,
  CredentialUnresolvedError,
  describeRef,
  parseRef,
  resolveRef,
  type CredentialRef,
} from "./credentials";

export const PROVIDERS = [
  "deepseek", "openai", "anthropic", "gemini", "groq", "openrouter", "mistral",
] as const;
export type Provider = (typeof PROVIDERS)[number];

export const PROVIDER_ENV: Record<Provider, string> = {
  deepseek: "DEEPSEEK_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  gemini: "GEMINI_API_KEY",
  groq: "GROQ_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  mistral: "MISTRAL_API_KEY",
};

/** Suggested models per provider (the UI offers free-text too). */
export const PROVIDER_MODELS: Record<Provider, string[]> = {
  deepseek: ["deepseek-chat", "deepseek-reasoner"],
  openai: ["gpt-4o-mini", "gpt-4o"],
  anthropic: ["claude-sonnet-4", "claude-3-5-haiku-latest"],
  gemini: ["gemini-3.8-flash", "gemini-3.1-flash-lite", "gemini-3.1-pro-preview"],
  groq: ["llama-3.3-70b-versatile", "mixtral-8x7b-32768"],
  openrouter: ["openrouter/auto"],
  mistral: ["mistral-small-latest", "mistral-large-latest"],
};

export interface Settings {
  provider?: Provider;
  model?: string;
  /** provider → credential reference. The file contains no secret. */
  key_refs?: Partial<Record<Provider, string>>;
  /**
   * @deprecated the pre-reference shape. Read only to REPORT it (so the operator is
   * told to migrate) and never used to authenticate. Kept in the type so a legacy
   * file is a named, visible state rather than a silently ignored field.
   */
  keys?: Partial<Record<Provider, string>>;
}

const SETTINGS_FILE = process.env.HELIX_SETTINGS_FILE ?? "/etc/helix/settings.json";

/** In-process copy so key lookups on the hot path stay synchronous. */
let current: Settings = {};

/** Providers whose literal key was found in the file and is therefore NOT in use. */
let legacyProviders: Provider[] = [];

export async function loadSettings(): Promise<Settings> {
  let raw: Settings = {};
  try {
    raw = JSON.parse(await fs.readFile(SETTINGS_FILE, "utf8")) as Settings;
  } catch {
    raw = {};
  }
  // Split the file into what we may use (references) and what we must not (literals).
  const refs: Partial<Record<Provider, string>> = {};
  const legacy: Provider[] = [];
  for (const [p, v] of Object.entries(raw.key_refs ?? {})) {
    if (!PROVIDERS.includes(p as Provider)) continue;
    try {
      parseRef(v, `key_refs.${p}`);
      refs[p as Provider] = String(v).trim();
    } catch {
      // A malformed reference is not a credential either. Report, never use.
      legacy.push(p as Provider);
    }
  }
  for (const [p, v] of Object.entries(raw.keys ?? {})) {
    if (!PROVIDERS.includes(p as Provider)) continue;
    if (typeof v === "string" && v.trim()) legacy.push(p as Provider);
  }
  legacyProviders = [...new Set(legacy)];
  current = { provider: raw.provider, model: raw.model, key_refs: refs };
  return current;
}

/** Providers whose literal key was found on disk and is not being used. */
export function legacyKeyProviders(): Provider[] {
  return [...legacyProviders];
}

export function getSettings(): Settings {
  return current;
}

export async function saveSettings(next: Settings): Promise<Settings> {
  current = next;
  await fs.mkdir(path.dirname(SETTINGS_FILE), { recursive: true });
  await fs.writeFile(SETTINGS_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  await fs.chmod(SETTINGS_FILE, 0o600).catch(() => {});
  return current;
}

/** The reference configured for a provider, if any. Never resolves it. */
export function keyRefFor(provider: Provider): string | undefined {
  return current.key_refs?.[provider];
}

/** Resolve one provider's credential at call time: reference first, env fallback.
 *
 * Returns undefined when nothing usable is configured, and records why in
 * `lastKeyProblem` so a route can explain the refusal without inventing one.
 */
export function keyFor(provider: Provider): string | undefined {
  const ref = keyRefFor(provider);
  if (ref) {
    try {
      return resolveRef(parseRef(ref, `key_refs.${provider}`), { field: `key_refs.${provider}` });
    } catch (e) {
      lastKeyProblem = e instanceof CredentialRefError || e instanceof CredentialUnresolvedError
        ? (e as Error).message
        : `key_refs.${provider} could not be resolved`;
      return undefined;
    }
  }
  const envValue = process.env[PROVIDER_ENV[provider]];
  return envValue || undefined;
}

/** Last refusal reason from keyFor, for a route or a health check to report. */
let lastKeyProblem: string | null = null;

export function lastKeyProblemFor(): string | null {
  return lastKeyProblem;
}

const ENV_TO_PROVIDER: Record<string, Provider> = Object.fromEntries(
  (Object.entries(PROVIDER_ENV) as [Provider, string][]).map(([p, e]) => [e, p]),
) as Record<string, Provider>;

export function providerForEnv(envName: string): Provider | undefined {
  return ENV_TO_PROVIDER[envName];
}

/**
 * The public view. Nothing here is a secret, and nothing here is derived FROM one:
 * the old `hint` was the first four and last three characters of the key, which is
 * seven characters of a credential in a JSON response. The reference is shown
 * instead, because the reference is what an operator needs to see.
 */
export function publicSettings() {
  const s = getSettings();
  const legacy = legacyKeyProviders();
  const providers = Object.fromEntries(
    PROVIDERS.map((p) => {
      const ref = keyRefFor(p);
      const usable = Boolean(ref) && !legacy.includes(p);
      const source = ref && usable ? "settings" : process.env[PROVIDER_ENV[p]] ? "env" : null;
      return [p, {
        hasKey: Boolean(keyFor(p)),
        source,
        ref: ref ?? null,
        refKind: refKindOf(ref),
        legacy: legacy.includes(p),
        models: PROVIDER_MODELS[p],
      }];
    }),
  );
  return {
    ok: true,
    provider: s.provider ?? "deepseek",
    model: s.model ?? "deepseek-chat",
    providers,
    legacy: {
      count: legacy.length,
      providers: legacy,
      reason: legacy.length
        ? "literal keys found in the settings file; they are NOT used. Run infra/migrate-settings-keys.py to move them behind a reference."
        : null,
    },
    refHelp: "env:NAME, file:/abs/path[#dotted.path], vault:item#field, kms:key-id",
    registry: publicRegistry(),
  };
}

function refKindOf(ref: string | undefined): string | null {
  if (!ref) return null;
  try {
    return describeRef(parseRef(ref, "ref")).kind;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Per-business AI configuration
//
// A business can point each *aspect* (the functions that actually call an LLM)
// at its own provider/model, and optionally carry its own provider key.
// Resolution is always: aspect override → business default → account default →
// built-in, with keys as business → account → env. Stored 0600 at
// /etc/helix/companies/<orgId>/ai.json.
// ---------------------------------------------------------------------------

export const ASPECTS: { key: string; label: string; hint: string }[] = [
  { key: "extraction",         label: "DNA extraction",    hint: "Reading a website into a card" },
  { key: "content_generation", label: "Content & copy",    hint: "Posts, emails, ad copy" },
  { key: "campaign_prd",       label: "Campaign planning", hint: "Turning a goal into a plan" },
  { key: "sales_qualify",      label: "Lead qualification",hint: "Scoring inbound leads" },
  { key: "sales_outreach",     label: "Outreach drafting", hint: "Cold email, LinkedIn, call scripts" },
  { key: "sales_review",       label: "Deal review",       hint: "Pipeline health reads" },
  { key: "intel_battle",       label: "Competitive intel", hint: "Battle cards and trends" },
  { key: "site_generate",      label: "Website builder",   hint: "Generating the landing page" },
  { key: "greeting_compile",   label: "Voice greeting",    hint: "Compiling the phone greeting" },
  { key: "playground_message", label: "Playground",        hint: "Test chats with the agent" },
];

export interface ScopeChoice {
  provider?: Provider;
  model?: string;
}

export interface CompanyAiSettings {
  provider?: Provider;                          // this business's default
  model?: string;
  scopes?: Record<string, ScopeChoice>;         // aspect key → override
  key_refs?: Partial<Record<Provider, string>>; // optional per-business credential REFERENCE
  /** @deprecated literal keys from before references; reported, never used. */
  keys?: Partial<Record<Provider, string>>;
  budgetCredits?: number;                       // monthly credit cap (0/absent = uncapped)
  voice?: VoiceSettings;                          // per-company voice/communication config (refs only)
  __voiceProblem?: string;
}

export interface VoiceSettings {
  /** Catalog reference "provider:voiceId" (see voiceResolver). Never a credential. */
  voice_profile?: string;
  language?: string;                              // BCP47-ish: "en", "en-GB", "de"
  greeting_enabled?: boolean;
  channels?: string[];                            // subset of VOICE_CHANNELS
  door_endpoints?: { voice?: string; chat?: string }; // endpoint REFERENCES (npub / sid / https), never credentials
  credential_ref?: string;                        // speech-provider credential REFERENCE (credentials.ts grammar)
}

export const VOICE_CHANNELS = ["phone", "chat", "messaging"] as const;
const VOICE_KEYS = new Set(["voice_profile", "language", "greeting_enabled", "channels", "door_endpoints", "credential_ref"]);
const VOICE_SECRET_KEYS = new Set(["api_key", "apikey", "apiKey", "secret", "token", "password", "nsec", "seckey", "private_key", "access_token", "keys"]);
const VOICE_RAW_SECRET_RE = /(sk-[A-Za-z0-9]|nsec1|-----BEGIN)/;
const VOICE_PROFILE_RE = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/;
const LANGUAGE_RE = /^[a-z]{2}(-[A-Z]{2})?$/;

/** Validate a voice block fail-closed. Errors name the FIELD, never a value. */
export function validateVoiceSettings(input: unknown, prefix = "voice"): { voice?: VoiceSettings; error?: { field: string; message: string } } {
  const err = (field: string, message: string) => ({ error: { field, message } });
  if (!input || typeof input !== "object" || Array.isArray(input)) return err(prefix, `${prefix} must be an object`);
  const raw = input as Record<string, unknown>;
  for (const k of Object.keys(raw)) {
    if (VOICE_SECRET_KEYS.has(k)) return err(`${prefix}.${k}`, `${prefix}.${k} is refused: store a credential_ref, never a literal key`);
    if (!VOICE_KEYS.has(k)) return err(`${prefix}.${k}`, `${prefix}.${k} is not a recognised voice field (fail closed on unknown fields)`);
  }
  const voice: VoiceSettings = {};
  if (raw.voice_profile !== undefined) {
    if (typeof raw.voice_profile !== "string" || raw.voice_profile.length > 128 || VOICE_RAW_SECRET_RE.test(raw.voice_profile) || !VOICE_PROFILE_RE.test(raw.voice_profile))
      return err(`${prefix}.voice_profile`, `${prefix}.voice_profile must be a "provider:voiceId" catalog reference`);
    voice.voice_profile = raw.voice_profile;
  }
  if (raw.language !== undefined) {
    if (typeof raw.language !== "string" || !LANGUAGE_RE.test(raw.language)) return err(`${prefix}.language`, `${prefix}.language must look like "en" or "en-GB"`);
    voice.language = raw.language;
  }
  if (raw.greeting_enabled !== undefined) {
    if (typeof raw.greeting_enabled !== "boolean") return err(`${prefix}.greeting_enabled`, `${prefix}.greeting_enabled must be true or false`);
    voice.greeting_enabled = raw.greeting_enabled;
  }
  if (raw.channels !== undefined) {
    if (!Array.isArray(raw.channels) || raw.channels.some((c) => typeof c !== "string" || !(VOICE_CHANNELS as readonly string[]).includes(c)))
      return err(`${prefix}.channels`, `${prefix}.channels must be a subset of: ${VOICE_CHANNELS.join(", ")}`);
    voice.channels = [...new Set(raw.channels as string[])];
  }
  if (raw.door_endpoints !== undefined) {
    if (!raw.door_endpoints || typeof raw.door_endpoints !== "object" || Array.isArray(raw.door_endpoints)) return err(`${prefix}.door_endpoints`, `${prefix}.door_endpoints must be an object`);
    const doors: NonNullable<VoiceSettings["door_endpoints"]> = {};
    for (const [door, v] of Object.entries(raw.door_endpoints as Record<string, unknown>)) {
      if (!["voice", "chat"].includes(door)) return err(`${prefix}.door_endpoints.${door}`, `${prefix}.door_endpoints.${door} is not a recognised door (fail closed)`);
      if (typeof v !== "string" || v.length > 256 || VOICE_RAW_SECRET_RE.test(v) || /\s/.test(v) || !(/^(npub1[0-9a-z]+|sid_[A-Za-z0-9_-]+|https:\/\/\S+)$/.test(v)))
        return err(`${prefix}.door_endpoints.${door}`, `${prefix}.door_endpoints.${door} must be an endpoint reference (npub, sid, or https URL)`);
      doors[door as "voice" | "chat"] = v;
    }
    voice.door_endpoints = doors;
  }
  if (raw.credential_ref !== undefined && raw.credential_ref !== null && raw.credential_ref !== "") {
    try { voice.credential_ref = parseRef(raw.credential_ref, `${prefix}.credential_ref`).raw; }
    catch (e) { const ce = e as CredentialRefError; return err(ce.field ?? `${prefix}.credential_ref`, ce.message); }
  }
  return { voice };
}

const companyVoiceProblems = new Map<string, string>();
export function getVoiceSettings(orgId?: string): VoiceSettings | null {
  if (!orgId) return null;
  return getCompanyAi(orgId).voice ?? null;
}
export function voiceProblemFor(orgId?: string): string | null {
  return orgId ? companyVoiceProblems.get(orgId) ?? null : null;
}
/** Public view: absent stays null/absent — no invented provider or voice default. */
export function publicVoiceSettings(orgId?: string) {
  const v = getVoiceSettings(orgId);
  let hasCredential = false;
  if (v?.credential_ref) { try { hasCredential = Boolean(resolveRef(parseRef(v.credential_ref, "voice.credential_ref"), { field: "voice.credential_ref" })); } catch { hasCredential = false; } }
  return {
    voice_profile: v?.voice_profile ?? null,
    language: v?.language ?? null,
    greeting_enabled: v?.greeting_enabled ?? null,
    channels: v?.channels ?? [],
    door_endpoints: v?.door_endpoints ?? {},
    credential_ref: v?.credential_ref ?? null,
    hasCredential,
    problem: voiceProblemFor(orgId),
  };
}

/** Per-company literal keys found on disk and not used, by company. */
const companyLegacy = new Map<string, Provider[]>();

const COMPANIES_DIR = process.env.HELIX_COMPANIES_DIR ?? "/etc/helix/companies";

/** orgId → settings. Filled at boot and on every save, read synchronously. */
const companyAi = new Map<string, CompanyAiSettings>();

export function getCompanyAi(orgId?: string): CompanyAiSettings {
  if (!orgId) return {};
  return companyAi.get(orgId) ?? {};
}

/** Populate the in-process cache from disk at boot. */
export async function loadAllCompanyAi(): Promise<number> {
  let n = 0;
  try {
    const entries = await fs.readdir(COMPANIES_DIR, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      try {
        const raw = JSON.parse(
          await fs.readFile(path.join(COMPANIES_DIR, e.name, "ai.json"), "utf8"),
        ) as CompanyAiSettings;
        const { clean, legacy } = splitCompanyKeys(raw);
        if (clean.__voiceProblem) { companyVoiceProblems.set(e.name, clean.__voiceProblem); delete clean.__voiceProblem; }
        companyAi.set(e.name, clean);
        if (legacy.length) companyLegacy.set(e.name, legacy);
        n++;
      } catch {
        // no ai.json for this business — fine
      }
    }
  } catch {
    // companies dir does not exist yet
  }
  return n;
}

/**
 * Keep only usable references. Literal keys are recorded as legacy and dropped, so a
 * migration cannot be completed by accident by a process that silently kept reading
 * them.
 */
function splitCompanyKeys(raw: CompanyAiSettings): { clean: CompanyAiSettings; legacy: Provider[] } {
  const refs: Partial<Record<Provider, string>> = {};
  const legacy: Provider[] = [];
  for (const [p, v] of Object.entries(raw.key_refs ?? {})) {
    if (!PROVIDERS.includes(p as Provider)) continue;
    try {
      parseRef(v, `key_refs.${p}`);
      refs[p as Provider] = String(v).trim();
    } catch {
      legacy.push(p as Provider);
    }
  }
  for (const [p, v] of Object.entries(raw.keys ?? {})) {
    if (!PROVIDERS.includes(p as Provider)) continue;
    if (typeof v === "string" && v.trim()) legacy.push(p as Provider);
  }
  const clean: CompanyAiSettings = { ...raw, key_refs: refs };
  delete clean.keys;
  if (raw.voice !== undefined) {
    const checked = validateVoiceSettings(raw.voice);
    if (checked.error) { delete clean.voice; clean.__voiceProblem = checked.error.field; }
    else clean.voice = checked.voice;
  }
  return { clean, legacy: [...new Set(legacy)] };
}

export function legacyCompanyKeyProviders(orgId?: string): Provider[] {
  if (!orgId) return [];
  return [...(companyLegacy.get(orgId) ?? [])];
}

export async function saveCompanyAi(orgId: string, next: CompanyAiSettings): Promise<CompanyAiSettings> {
  delete next.__voiceProblem;
  companyAi.set(orgId, next);
  if (!next.keys || !Object.keys(next.keys).length) companyLegacy.delete(orgId);
  const dir = path.join(COMPANIES_DIR, orgId);
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, "ai.json");
  await fs.writeFile(file, JSON.stringify(next, null, 2), { mode: 0o600 });
  await fs.chmod(file, 0o600).catch(() => {});
  return next;
}

function defaultModelFor(p: Provider): string {
  return PROVIDER_MODELS[p]?.[0] ?? builtinRegistryModel();
}

/** Shipped registry default, so the built-in model is configuration. */
function builtinRegistryModel(): string {
  try {
    return resolveSlot("llm").model || "deepseek-chat";
  } catch {
    return "deepseek-chat";
  }
}

/**
 * Tenant registry slot when a company file overrides the shipped default.
 * Missing file or a defaults-only result returns null so legacy ai.json
 * and account settings keep today's behaviour.
 */
function tenantRegistryModel(orgId?: string, aspect?: string): { model: string; source: string } | null {
  if (!orgId) return null;
  try {
    const slot = resolveSlot("llm", orgId, aspect);
    if (slot.source !== "tenant" && slot.source !== "tenant-aspect") return null;
    if (!slot.model) return null;
    const source = slot.source === "tenant-aspect" && aspect
      ? `registry · ${aspect}`
      : "registry · tenant";
    return { model: slot.model, source };
  } catch {
    return null;
  }
}

/**
 * Model resolution for one call. Returns the source too, so the UI can say
 * honestly where a given model choice is coming from.
 */
export function resolveModel(
  orgId?: string,
  aspect?: string,
): { provider: Provider; model: string; source: string } {
  const c = getCompanyAi(orgId);
  const g = getSettings();
  const scope = aspect ? c.scopes?.[aspect] : undefined;

  if (scope?.model || scope?.provider) {
    const provider = (scope.provider ?? c.provider ?? g.provider ?? "deepseek") as Provider;
    return { provider, model: scope.model || defaultModelFor(provider), source: `business · ${aspect}` };
  }
  const aspectRegistry = tenantRegistryModel(orgId, aspect);
  if (aspectRegistry && aspect && aspectRegistry.source.startsWith("registry · ") && aspectRegistry.source !== "registry · tenant") {
    const provider = (c.provider ?? g.provider ?? "deepseek") as Provider;
    return { provider, model: aspectRegistry.model, source: aspectRegistry.source };
  }
  if (c.model || c.provider) {
    const provider = (c.provider ?? g.provider ?? "deepseek") as Provider;
    return { provider, model: c.model || defaultModelFor(provider), source: "business default" };
  }
  const tenantRegistry = tenantRegistryModel(orgId);
  if (tenantRegistry) {
    const provider = (c.provider ?? g.provider ?? "deepseek") as Provider;
    return { provider, model: tenantRegistry.model, source: tenantRegistry.source };
  }
  if (g.model || g.provider) {
    const provider = (g.provider ?? "deepseek") as Provider;
    return { provider, model: g.model || defaultModelFor(provider), source: "account default" };
  }
  return { provider: "deepseek", model: builtinRegistryModel(), source: "built-in" };
}

/** Credential REFERENCE for a provider, scoped: business → account. Never resolves. */
export function keyRefForProvider(provider: Provider, orgId?: string): string | undefined {
  return getCompanyAi(orgId).key_refs?.[provider] || keyRefFor(provider);
}

/** Key for a provider, scoped and resolved at call time: business → account → env. */
export function keyForProvider(provider: Provider, orgId?: string): string | undefined {
  const ref = getCompanyAi(orgId).key_refs?.[provider];
  if (ref) {
    try {
      return resolveRef(parseRef(ref, `key_refs.${provider}`), { field: `key_refs.${provider}` });
    } catch {
      // A business reference that cannot resolve must not fall through to a
      // different account's credential: that would silently bill the wrong tenant.
      return undefined;
    }
  }
  return keyFor(provider);
}

/** Monthly credit cap for a business (0 / undefined = uncapped). */
export function budgetCreditsFor(orgId?: string): number {
  const b = getCompanyAi(orgId).budgetCredits;
  return typeof b === "number" && b > 0 ? b : 0;
}

/** Never returns raw secrets — presence, hint and effective resolution only. */
export function publicCompanyAi(orgId?: string) {
  const c = getCompanyAi(orgId);
  const g = getSettings();
  return {
    ok: true,
    orgId: orgId ?? null,
    provider: c.provider ?? null,
    model: c.model ?? null,
    scopes: c.scopes ?? {},
    effective: Object.fromEntries(ASPECTS.map((a) => [a.key, resolveModel(orgId, a.key)])),
    keys: Object.fromEntries(
      PROVIDERS.map((p) => {
        const ref = keyRefForProvider(p, orgId);
        const legacy = legacyCompanyKeyProviders(orgId).includes(p);
        return [
          p,
          {
            hasKey: Boolean(keyForProvider(p, orgId)),
            source: ref && !legacy ? "business" : keyRefFor(p) ? "account" : process.env[PROVIDER_ENV[p]] ? "env" : null,
            ref: ref ?? null,
            refKind: refKindOf(ref),
            legacy,
            models: PROVIDER_MODELS[p],
          },
        ];
      }),
    ),
    legacy: {
      count: legacyCompanyKeyProviders(orgId).length,
      providers: legacyCompanyKeyProviders(orgId),
    },
    aspects: ASPECTS,
    providers: PROVIDERS,
    account: { provider: g.provider ?? "deepseek", model: g.model ?? "deepseek-chat" },
    budgetCredits: budgetCreditsFor(orgId),
    voice: publicVoiceSettings(orgId),
    registry: publicRegistry(orgId),
  };
}

/**
 * Validate a `{provider: value}` map from a request body into references.
 *
 * Empty string clears. Anything that is not a reference is refused with the field
 * name in the message and no part of the value, and the caller turns that into a
 * 400. Callers must NOT fall back to storing what arrived: a settings file that
 * accepts an unknown string is a settings file that will eventually hold a key.
 */
export function collectKeyRefs(
  input: Record<string, unknown>,
  fieldPrefix: string,
): { refs: Partial<Record<Provider, string>>; error?: { field: string; message: string } } {
  const refs: Partial<Record<Provider, string>> = {};
  for (const [p, raw] of Object.entries(input)) {
    if (!PROVIDERS.includes(p as Provider)) continue;
    if (raw === "" || raw === null) continue; // clears this provider
    const field = `${fieldPrefix}.${p}`;
    try {
      refs[p as Provider] = parseRef(raw, field).raw;
    } catch (e) {
      const err = e as CredentialRefError;
      return { refs, error: { field: err.field ?? field, message: err.message } };
    }
  }
  return { refs };
}
