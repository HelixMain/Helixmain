/**
 * aiGateway — multi-LLM gateway with:
 *   - neuralCache (SHA-256, 5-minute TTL, in-memory + on-disk)
 *   - JSON repair (up to 2 attempts)
 *   - cost calculation + logging
 *   - fallback chain (primary → openrouter → deepseek)
 *   - inference strategies: standard | cot | self_consistency
 *
 * No external LLM SDK dependencies — raw fetch only.
 * Keys come exclusively from process.env.
 */

import { createHash } from "crypto";
import * as fs from "fs/promises";
import * as path from "path";
import { CostEntry, costLog } from "./costLog";
import { usageLedger, UsageLimitError } from "./usageLedger";
import { keyForProvider, resolveModel } from "./settings";
import { selectSlot } from "./providerRegistry";
import {
  HttpError,
  ProviderError,
  fetchWithTimeout,
  retryByCode,
} from "./providerCall";
// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type Provider = "deepseek" | "openai" | "anthropic" | "gemini" | "groq" | "openrouter" | "mistral";
export type InferenceStrategy = "standard" | "cot" | "self_consistency";

export interface AiRequest {
  prompt: string;
  systemPrompt?: string;
  provider?: Provider;
  model?: string;
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  strategy?: InferenceStrategy;
  cacheKey?: string;
  /** Business this call is for — drives per-business model + key resolution. */
  orgId?: string;
  /** Business aspect (e.g. sales_outreach) — drives per-aspect model override. */
  operationType?: string;
}

export interface AiResponse {
  text: string;
  provider: Provider;
  model: string;
  /** Where the provider/model came from (business · aspect / business default /
   *  account default / built-in / explicit). */
  modelSource: string;
  cached: boolean;
  fallbackTriggered: boolean;
  cost: CostEntry;
  repairAttempts: number;
}

// Re-export CostEntry so consumers can import it from here if convenient.
export type { CostEntry };

// ---------------------------------------------------------------------------
// Cost table — per-1M-tokens pricing
// ---------------------------------------------------------------------------

interface ModelPricing {
  inPer1M: number;
  outPer1M: number;
}

const COST_TABLE: Record<string, ModelPricing> = {
  "deepseek-chat":               { inPer1M: 0.14,  outPer1M: 0.28 },
  "gpt-4o-mini":                 { inPer1M: 0.15,  outPer1M: 0.60 },
  "gpt-4o":                      { inPer1M: 2.50,  outPer1M: 10.00 },
  "claude-haiku-4-5":            { inPer1M: 0.80,  outPer1M: 4.00 },
  "gemini-1.5-flash":            { inPer1M: 0.075, outPer1M: 0.30 },
  "llama-3.1-70b-versatile":     { inPer1M: 0.59,  outPer1M: 0.79 },
  "mistral-large-latest":        { inPer1M: 3.00,  outPer1M: 9.00 },
  "openrouter/auto":             { inPer1M: 1.00,  outPer1M: 3.00 },
};
const DEFAULT_PRICING: ModelPricing = { inPer1M: 1.00, outPer1M: 3.00 };

function calcCost(
  provider: Provider,
  model: string,
  tokensIn: number,
  tokensOut: number,
  operationType: string,
): CostEntry {
  const pricing = COST_TABLE[model] ?? DEFAULT_PRICING;
  const costUsd =
    (tokensIn / 1_000_000) * pricing.inPer1M +
    (tokensOut / 1_000_000) * pricing.outPer1M;
  return {
    provider,
    model,
    operationType,
    tokensIn,
    tokensOut,
    costUsd,
    timestamp: new Date().toISOString(),
  };
}

// ---------------------------------------------------------------------------
// neuralCache — in-memory
// ---------------------------------------------------------------------------

interface CacheEntry {
  response: AiResponse;
  expiresAt: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const neuralCache = new Map<string, CacheEntry>();

function cacheGet(key: string): AiResponse | null {
  const entry = neuralCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    neuralCache.delete(key);
    return null;
  }
  return entry.response;
}

function cacheSet(key: string, response: AiResponse): void {
  neuralCache.set(key, { response, expiresAt: Date.now() + CACHE_TTL_MS });
}

function makeCacheKey(req: AiRequest): string {
  // provider/model here are already resolved by call(); orgId + aspect are part
  // of the key so two businesses never share a cached answer.
  const raw = `${req.orgId ?? "-"}:${req.operationType ?? "-"}:${req.provider}:${req.model}:${req.prompt}:${req.systemPrompt ?? ""}`;
  return createHash("sha256").update(raw).digest("hex");
}

// ---------------------------------------------------------------------------
// neuralCache — on-disk layer
// ---------------------------------------------------------------------------

const NEURAL_CACHE_DIR = process.env.NEURAL_CACHE_DIR ?? "/etc/helix/cache/neural";
const NEURAL_CACHE_TTL_MS =
  (parseInt(process.env.NEURAL_CACHE_TTL_SECONDS ?? "300", 10)) * 1000;

interface DiskCacheFile {
  response: AiResponse;
  expiresAt: number;
}

async function diskCacheGet(key: string): Promise<AiResponse | null> {
  try {
    const filePath = path.join(NEURAL_CACHE_DIR, `${key}.json`);
    const raw = await fs.readFile(filePath, "utf8");
    const data = JSON.parse(raw) as DiskCacheFile;
    if (Date.now() > data.expiresAt) return null;
    return data.response;
  } catch {
    return null;
  }
}

function diskCacheSet(key: string, response: AiResponse): void {
  // fire-and-forget
  (async () => {
    try {
      await fs.mkdir(NEURAL_CACHE_DIR, { recursive: true });
      const filePath = path.join(NEURAL_CACHE_DIR, `${key}.json`);
      const data: DiskCacheFile = { response, expiresAt: Date.now() + NEURAL_CACHE_TTL_MS };
      await fs.writeFile(filePath, JSON.stringify(data));
    } catch {
      // never throw
    }
  })();
}

// ---------------------------------------------------------------------------
// Provider implementations
// ---------------------------------------------------------------------------

interface ProviderResult {
  text: string;
  tokensIn: number;
  tokensOut: number;
}

// OpenAI-compatible shape (deepseek / openai / groq / openrouter / mistral)
async function callOpenAICompat(
  url: string,
  apiKey: string,
  model: string,
  systemPrompt: string | undefined,
  userPrompt: string,
  temperature: number,
  maxTokens: number,
  jsonMode: boolean,
  timeoutMs: number,
): Promise<ProviderResult> {
  const messages: Array<{ role: string; content: string }> = [];
  if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
  messages.push({ role: "user", content: userPrompt });

  const body: Record<string, unknown> = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
  };
  if (jsonMode) body.response_format = { type: "json_object" };

  const res = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    // HttpError carries the taxonomy code, so the retry loop never parses a message.
    throw new HttpError(res.status, `HTTP ${res.status} from ${url}: ${text.slice(0, 300)}`);
  }

  const json = (await res.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };

  const text = json.choices?.[0]?.message?.content ?? "";
  const tokensIn = json.usage?.prompt_tokens ?? 0;
  const tokensOut = json.usage?.completion_tokens ?? 0;
  return { text, tokensIn, tokensOut };
}

// Anthropic
async function callAnthropic(
  apiKey: string,
  model: string,
  systemPrompt: string | undefined,
  userPrompt: string,
  temperature: number,
  maxTokens: number,
  timeoutMs: number,
): Promise<ProviderResult> {
  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens,
    temperature,
    messages: [{ role: "user", content: userPrompt }],
  };
  if (systemPrompt) body.system = systemPrompt;

  const res = await fetchWithTimeout(
    "https://api.anthropic.com/v1/messages",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new HttpError(res.status, `HTTP ${res.status} from Anthropic: ${text.slice(0, 300)}`);
  }

  const json = (await res.json()) as {
    content?: Array<{ type: string; text?: string }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };

  const text =
    json.content?.find((b) => b.type === "text")?.text ?? "";
  const tokensIn = json.usage?.input_tokens ?? 0;
  const tokensOut = json.usage?.output_tokens ?? 0;
  return { text, tokensIn, tokensOut };
}

// Gemini
async function callGemini(
  apiKey: string,
  model: string,
  systemPrompt: string | undefined,
  userPrompt: string,
  temperature: number,
  maxTokens: number,
  timeoutMs: number,
): Promise<ProviderResult> {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;

  const contents: Array<{ role: string; parts: Array<{ text: string }> }> = [];
  if (systemPrompt) {
    contents.push({ role: "user", parts: [{ text: systemPrompt }] });
    contents.push({ role: "model", parts: [{ text: "Understood." }] });
  }
  contents.push({ role: "user", parts: [{ text: userPrompt }] });

  const body = {
    contents,
    generationConfig: {
      temperature,
      maxOutputTokens: maxTokens,
    },
  };

  const res = await fetchWithTimeout(
    url,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    timeoutMs,
  );

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    // The Gemini key rides in the query string, so the message must not echo the URL.
    throw new HttpError(res.status, `HTTP ${res.status} from Gemini: ${text.slice(0, 300)}`);
  }

  const json = (await res.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string }> };
    }>;
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
    };
  };

  const text =
    json.candidates?.[0]?.content?.parts?.[0]?.text ?? "";
  const tokensIn = json.usageMetadata?.promptTokenCount ?? 0;
  const tokensOut = json.usageMetadata?.candidatesTokenCount ?? 0;
  return { text, tokensIn, tokensOut };
}

// ---------------------------------------------------------------------------
// Route to provider
// ---------------------------------------------------------------------------

/** Key for a provider, scoped to the business when known: business → account → env. */
function keyForProviderOrThrow(provider: Provider, orgId?: string): string {
  const val = keyForProvider(provider, orgId);
  if (!val) throw new Error(`No API key configured for provider: ${provider}`);
  return val;
}

async function callProvider(
  provider: Provider,
  model: string,
  systemPrompt: string | undefined,
  userPrompt: string,
  temperature: number,
  maxTokens: number,
  jsonMode: boolean,
  orgId: string | undefined,
  timeoutMs: number,
): Promise<ProviderResult> {
  switch (provider) {
    case "deepseek":
      return callOpenAICompat(
        "https://api.deepseek.com/v1/chat/completions",
        keyForProviderOrThrow("deepseek", orgId),
        model,
        systemPrompt,
        userPrompt,
        temperature,
        maxTokens,
        jsonMode,
        timeoutMs,
      );
    case "openai":
      return callOpenAICompat(
        "https://api.openai.com/v1/chat/completions",
        keyForProviderOrThrow("openai", orgId),
        model,
        systemPrompt,
        userPrompt,
        temperature,
        maxTokens,
        jsonMode,
        timeoutMs,
      );
    case "groq":
      return callOpenAICompat(
        "https://api.groq.com/openai/v1/chat/completions",
        keyForProviderOrThrow("groq", orgId),
        model,
        systemPrompt,
        userPrompt,
        temperature,
        maxTokens,
        jsonMode,
        timeoutMs,
      );
    case "anthropic":
      return callAnthropic(
        keyForProviderOrThrow("anthropic", orgId),
        model,
        systemPrompt,
        userPrompt,
        temperature,
        maxTokens,
        timeoutMs,
      );
    case "gemini":
      return callGemini(
        keyForProviderOrThrow("gemini", orgId),
        model,
        systemPrompt,
        userPrompt,
        temperature,
        maxTokens,
        timeoutMs,
      );
    case "openrouter":
      return callOpenAICompat(
        "https://openrouter.ai/api/v1/chat/completions",
        keyForProviderOrThrow("openrouter", orgId),
        model,
        systemPrompt,
        userPrompt,
        temperature,
        maxTokens,
        jsonMode,
        timeoutMs,
      );
    case "mistral":
      return callOpenAICompat(
        "https://api.mistral.ai/v1/chat/completions",
        keyForProviderOrThrow("mistral", orgId),
        model,
        systemPrompt,
        userPrompt,
        temperature,
        maxTokens,
        jsonMode,
        timeoutMs,
      );
    default: {
      // exhaustive check
      const _: never = provider;
      throw new Error(`Unknown provider: ${String(_)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// JSON repair
// ---------------------------------------------------------------------------

function tryParseJson(text: string): unknown | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function extractJsonBlock(text: string): string | null {
  // Strip markdown code fences first
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) return fenceMatch[1].trim();

  // Extract first {...} or [...] block
  const objMatch = text.match(/(\{[\s\S]*\})/);
  if (objMatch) return objMatch[1];

  const arrMatch = text.match(/(\[[\s\S]*\])/);
  if (arrMatch) return arrMatch[1];

  return null;
}

async function repairJson(
  rawText: string,
  originalPrompt: string,
  provider: Provider,
  model: string,
  systemPrompt: string | undefined,
  temperature: number,
  maxTokens: number,
  attempt: number,
  orgId: string | undefined,
  timeoutMs: number,
): Promise<{ text: string; attempts: number; extraTokensIn: number; extraTokensOut: number }> {
  let attempts = attempt;
  let extraTokensIn = 0;
  let extraTokensOut = 0;
  let text = rawText;

  // Step 1: direct parse
  if (tryParseJson(text) !== null) return { text, attempts, extraTokensIn, extraTokensOut };

  // Step 2: extract block
  const extracted = extractJsonBlock(text);
  if (extracted && tryParseJson(extracted) !== null) {
    return { text: extracted, attempts, extraTokensIn, extraTokensOut };
  }

  // Steps 3+4: retry with LLM (max 2 total repair attempts)
  while (attempts < 2) {
    attempts++;
    const repairPrompt = `Return ONLY valid JSON, no explanation: ${originalPrompt}`;
    const result = await callProvider(
      provider,
      model,
      systemPrompt,
      repairPrompt,
      temperature,
      maxTokens,
      true,
      orgId,
      timeoutMs,
    );
    extraTokensIn += result.tokensIn;
    extraTokensOut += result.tokensOut;
    text = result.text;

    if (tryParseJson(text) !== null) {
      return { text, attempts, extraTokensIn, extraTokensOut };
    }
    const ex2 = extractJsonBlock(text);
    if (ex2 && tryParseJson(ex2) !== null) {
      return { text: ex2, attempts, extraTokensIn, extraTokensOut };
    }
  }

  throw new Error(
    `REPAIR_FAILED: could not coerce LLM response to valid JSON after ${attempts} repair attempt(s)`,
  );
}

// ---------------------------------------------------------------------------
// self_consistency: call 3x, pick most common answer
// ---------------------------------------------------------------------------

async function selfConsistency(
  provider: Provider,
  model: string,
  systemPrompt: string | undefined,
  userPrompt: string,
  maxTokens: number,
  jsonMode: boolean,
  orgId: string | undefined,
  timeoutMs: number,
): Promise<{ text: string; totalIn: number; totalOut: number }> {
  const TEMP = 0.7;
  const calls = await Promise.all(
    [0, 1, 2].map(() =>
      callProvider(provider, model, systemPrompt, userPrompt, TEMP, maxTokens, jsonMode, orgId, timeoutMs),
    ),
  );

  const totalIn = calls.reduce((s, c) => s + c.tokensIn, 0);
  const totalOut = calls.reduce((s, c) => s + c.tokensOut, 0);

  if (jsonMode) {
    // Return the first response that parses as valid JSON (majority not meaningful for structured data)
    for (const c of calls) {
      const extracted = extractJsonBlock(c.text) ?? c.text;
      if (tryParseJson(extracted) !== null) {
        return { text: extracted, totalIn, totalOut };
      }
    }
    // Fallback: first response
    return { text: calls[0].text, totalIn, totalOut };
  }

  // For text: pick the most common answer by exact match
  const freq = new Map<string, number>();
  for (const c of calls) {
    freq.set(c.text, (freq.get(c.text) ?? 0) + 1);
  }
  let best = calls[0].text;
  let bestCount = 0;
  for (const [txt, count] of freq) {
    if (count > bestCount) {
      best = txt;
      bestCount = count;
    }
  }
  return { text: best, totalIn, totalOut };
}

// ---------------------------------------------------------------------------
// AiGateway class
// ---------------------------------------------------------------------------

const DEFAULT_PROVIDER: Provider = "deepseek";
const DEFAULT_MODEL = "deepseek-chat";
const DEFAULT_TEMP = 0.7;
const DEFAULT_MAX_TOKENS = 2048;

/** Injectable so tests do not wait 250 ms to prove a retry happened. */
let sleepMs: (ms: number) => Promise<void> = (ms) => new Promise<void>((r) => setTimeout(r, ms));

export function setGatewaySleepForTests(fn: ((ms: number) => Promise<void>) | null): void {
  sleepMs = fn ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
}

export class AiGateway {
  async call(req: AiRequest): Promise<AiResponse> {
    // Per-business, per-aspect resolution: aspect override → business default
    // → account default → built-in. Explicit req.provider/model always win.
    const resolved = resolveModel(req.orgId, req.operationType);
    const provider: Provider = req.provider ?? resolved.provider;
    let model = req.model ?? resolved.model;
    const modelSource = req.provider || req.model ? "explicit" : resolved.source;
    const temperature = req.temperature ?? DEFAULT_TEMP;
    const jsonMode = req.jsonMode ?? false;
    const strategy = req.strategy ?? "standard";

    // Registry-derived limits and timeout for the llm role. `selectSlot` refuses a
    // role whose candidates are all disabled or lack the capability, which is the
    // point: a provider the owner turned off must not be called by a fallback that
    // never asked. When the tenant has its own registry entry, its model wins over
    // the legacy settings resolver; otherwise settings keep their say, so nothing
    // silently changes for an account that never wrote a registry file.
    let registryTimeoutMs: number | undefined;
    let cap: number | null = null;
    try {
      const slot = selectSlot("llm", req.orgId);
      registryTimeoutMs = slot.timeout_sec ? Math.round(slot.timeout_sec * 1000) : undefined;
      cap = slot.max_output_tokens;
      if (slot.source !== "defaults" && slot.model && !req.model) {
        model = slot.model;
      }
    } catch (err) {
      // A refusal is the registry saying no (every candidate disabled, or the
      // capability is gone) and must reach the caller as itself. Anything else
      // means the registry could not be read, and the legacy key checks apply.
      if (err instanceof ProviderError || (err instanceof Error && err.name === "SelectionError")) throw err;
      registryTimeoutMs = undefined;
      cap = null;
    }
    const timeoutMs = registryTimeoutMs ?? 30_000;
    const attempts = 3;
    const maxTokens = Math.min(req.maxTokens ?? DEFAULT_MAX_TOKENS, cap ?? Number.MAX_SAFE_INTEGER);

    // Apply CoT
    let systemPrompt = req.systemPrompt;
    if (strategy === "cot") {
      systemPrompt = systemPrompt
        ? `Think step by step. ${systemPrompt}`
        : "Think step by step.";
    }

    // neuralCache check — in-memory first
    const cacheKey = req.cacheKey ?? makeCacheKey({ ...req, provider, model });
    const cached = cacheGet(cacheKey);
    if (cached) {
      _recordCall(true);
      return { ...cached, cached: true };
    }

    // Disk cache check
    const diskCached = await diskCacheGet(cacheKey);
    if (diskCached) {
      cacheSet(cacheKey, diskCached);
      _recordCall(true);
      return { ...diskCached, cached: true };
    }

    _recordCall(false);

    // Usage-limit gate (services/usageLedger.ts): when this company is over
    // its configured limit for the llm role, refuse by name BEFORE any
    // provider call is made. Cache hits above spend nothing and so are
    // not charged. Unattributed calls (no orgId) cannot be metered per
    // company and pass, as they did before this ledger existed.
    if (req.orgId) {
      usageLedger().checkLimit(req.orgId, "llm");
    }

    // Dispatch call (with fallback)
    let fallbackTriggered = false;
    let tokensIn = 0;
    let tokensOut = 0;
    let text: string;

    // Every provider request goes through retryByCode: a 429 or a 5xx is retried
    // with a capped backoff, a 401 is final on the first attempt, and a timeout is
    // a real deadline rather than a request that can hang a customer's chat.
    const doCall = async (prov: Provider, mod: string): Promise<ProviderResult> => {
      const run = async (): Promise<ProviderResult> => {
        if (strategy === "self_consistency") {
          const r = await selfConsistency(prov, mod, systemPrompt, req.prompt, maxTokens, jsonMode, req.orgId, timeoutMs);
          return { text: r.text, tokensIn: r.totalIn, tokensOut: r.totalOut };
        }
        return callProvider(prov, mod, systemPrompt, req.prompt, temperature, maxTokens, jsonMode, req.orgId, timeoutMs);
      };
      const out = await retryByCode(run, { attempts, sleep: sleepMs });
      return out.value;
    };

    let effectiveProvider: Provider = provider;
    let effectiveModel: string = model;
    let result: ProviderResult;
    try {
      result = await doCall(provider, model);
    } catch (primaryErr) {
      if (provider === DEFAULT_PROVIDER) {
        // Already deepseek — nothing to fall back to
        throw primaryErr;
      }
      // Only fall back if OpenRouter key is available — never silently fall
      // back to DeepSeek, because that hides misconfigured-key errors from the user.
      let openRouterResult: ProviderResult | null = null;
      try {
        keyForProviderOrThrow("openrouter", req.orgId); // throws if missing
        openRouterResult = await doCall("openrouter", "openrouter/auto");
      } catch {
        // openrouter key missing or call failed
      }
      if (openRouterResult !== null) {
        fallbackTriggered = true;
        effectiveProvider = "openrouter";
        effectiveModel = "openrouter/auto";
        result = openRouterResult;
      } else {
        // Surface the original error so the caller knows which provider failed
        throw new Error(
          `${provider} call failed and no fallback key is available. ` +
          `Original error: ${primaryErr instanceof Error ? primaryErr.message : String(primaryErr)}`
        );
      }
    }

    text = result.text;
    tokensIn = result.tokensIn;
    tokensOut = result.tokensOut;

    // JSON repair
    let repairAttempts = 0;

    if (jsonMode) {
      const repaired = await repairJson(
        text,
        req.prompt,
        effectiveProvider,
        effectiveModel,
        systemPrompt,
        temperature,
        maxTokens,
        0,
        req.orgId,
        timeoutMs,
      );
      text = repaired.text;
      repairAttempts = repaired.attempts;
      tokensIn += repaired.extraTokensIn;
      tokensOut += repaired.extraTokensOut;
    }

    // Cost
    const cost = calcCost(
      effectiveProvider,
      effectiveModel,
      tokensIn,
      tokensOut,
      "inference",
    );
    costLog.logCost(cost);
    // Durable per-company cost row (§12): priced from the operator's config
    // price table, or recorded unknown_price when no price is configured.
    // A ledger write fault never retroactively fails an answered call; it
    // is logged by name instead.
    if (req.orgId) {
      try {
        usageLedger().recordCall({
          companyId: req.orgId,
          role: "llm",
          provider: effectiveProvider,
          model: effectiveModel,
          operationType: req.operationType,
          tokensIn,
          tokensOut,
        });
      } catch (e) {
        console.error(`usage ledger: cost row failed for ${req.orgId}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }

    const response: AiResponse = {
      text,
      provider: effectiveProvider,
      model: effectiveModel,
      modelSource,
      cached: false,
      fallbackTriggered,
      cost,
      repairAttempts,
    };

    cacheSet(cacheKey, response);
    diskCacheSet(cacheKey, response);
    return response;
  }
}

export const aiGateway = new AiGateway();

// ---------------------------------------------------------------------------
// Cache stats (module-level counters — incremented by cacheGet / cacheSet)
// ---------------------------------------------------------------------------

let _totalCalls = 0;
let _cacheHits  = 0;

export function _recordCall(hit: boolean): void {
  _totalCalls++;
  if (hit) _cacheHits++;
}

export function getCacheStats(): { size: number; hitRate: number } {
  return {
    size:    neuralCache.size,
    hitRate: _totalCalls > 0 ? Math.round((_cacheHits / _totalCalls) * 1000) / 10 : 0,
  };
}
