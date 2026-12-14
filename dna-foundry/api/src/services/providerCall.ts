/**
 * providerCall — the one place a provider request is attempted, retried, timed
 * out and normalized.
 *
 * `selectSlot()` answers who serves a request. This answers how it is made:
 *
 *   - every attempt carries a real timeout (AbortSignal), because a fetch with no
 *     deadline is a request that can outlive the customer's patience;
 *   - failures are normalized to the same six PORT_* codes the Python side uses,
 *     so a dashboard, a probe and a generation call describe a 429 the same way;
 *   - retry follows the CODE: rate limit, timeout and provider error get another
 *     attempt; auth and input errors are final, because a 401 is the same answer
 *     forever and retrying it spends rate-limit budget to learn nothing;
 *   - the terminal error is a `ProviderError` with `.code`, so a caller branches
 *     on a constant instead of parsing a message.
 */
import { ProviderSlot, SelectionError, selectSlot } from "./providerRegistry";

export type PortCode =
  | "PORT_AUTH_FAILED"
  | "PORT_RATE_LIMITED"
  | "PORT_TIMEOUT"
  | "PORT_UNSUPPORTED_CAPABILITY"
  | "PORT_INVALID_INPUT"
  | "PORT_PROVIDER_ERROR";

/** Mirrored from card-protocol's six-code taxonomy (see docs/provider-health.md). */
export const PORT_CODES: PortCode[] = [
  "PORT_AUTH_FAILED",
  "PORT_RATE_LIMITED",
  "PORT_TIMEOUT",
  "PORT_UNSUPPORTED_CAPABILITY",
  "PORT_INVALID_INPUT",
  "PORT_PROVIDER_ERROR",
];

export const RETRYABLE_CODES: ReadonlySet<PortCode> = new Set<PortCode>([
  "PORT_RATE_LIMITED",
  "PORT_TIMEOUT",
  "PORT_PROVIDER_ERROR",
]);

export function isRetryable(code: string | null | undefined): boolean {
  return code !== null && code !== undefined && RETRYABLE_CODES.has(code as PortCode);
}

export function codeForStatus(status: number): PortCode {
  if (status === 401 || status === 402 || status === 403) return "PORT_AUTH_FAILED";
  if (status === 429) return "PORT_RATE_LIMITED";
  if (status === 404 || status === 405 || status === 501) return "PORT_UNSUPPORTED_CAPABILITY";
  if (status === 408) return "PORT_TIMEOUT";
  if (status >= 400 && status < 500) return "PORT_INVALID_INPUT";
  return "PORT_PROVIDER_ERROR";
}

/** A node fetch abort and a DOM AbortError are the same thing: the provider was slow. */
export function codeForException(err: unknown): PortCode {
  if (err && typeof err === "object") {
    const name = (err as { name?: string }).name ?? "";
    const message = (err as { message?: string }).message ?? "";
    if (name === "AbortError" || name === "TimeoutError" || /timed? ?out/i.test(message)) {
      return "PORT_TIMEOUT";
    }
  }
  return "PORT_PROVIDER_ERROR";
}

/** One readable line: no stack, and the credential replaced if a transport echoes it. */
export function scrub(text: string, secret?: string | null): string {
  let out = text;
  if (secret && out.includes(secret)) out = out.split(secret).join("[redacted]");
  out = out
    .split("\n")
    .filter((line) => !/^\s+at /.test(line) && !line.startsWith("Traceback"))
    .join(" ")
    .trim();
  return out.slice(0, 200);
}

export class ProviderError extends Error {
  constructor(
    readonly code: PortCode,
    message: string,
    readonly detail: { role: string; model: string | null; attempts: number; retryable: boolean },
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

export interface AttemptContext {
  slot: ProviderSlot;
  attempt: number;
  timeoutMs: number;
}

export interface CallOptions {
  role?: string;
  tenant?: string | null;
  capability?: string;
  aspect?: string;
  attempts?: number;
  /** Per-attempt timeout. Falls back to the slot's `timeout_sec`, then 30s. */
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface CallOutcome<T> {
  value: T;
  slot: ProviderSlot;
  attempts: number;
  latencyMs: number;
}

export const DEFAULT_TIMEOUT_MS = 30_000;
export const DEFAULT_ATTEMPTS = 3;
export const MAX_BACKOFF_MS = 4_000;

/** Short and capped: a caller waiting on a provider is a customer waiting. */
export function backoffMs(attempt: number): number {
  return Math.min(250 * 2 ** (attempt - 1), MAX_BACKOFF_MS);
}

export interface RetryOptions {
  attempts?: number;
  sleep?: (ms: number) => Promise<void>;
  /** Called after each failed attempt, for logging or metrics. */
  onFailure?: (code: PortCode, attempt: number, err: unknown) => void;
}

export interface RetryOutcome<T> {
  value: T;
  attempts: number;
}

/**
 * The retry loop itself, without selection.
 *
 * Split out because a call site that already knows which provider to use (the
 * gateway's explicit-provider path) still needs identical retry rules. Two
 * implementations of "is a 429 retryable" is how they start to disagree.
 */
export async function retryByCode<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryOptions = {},
): Promise<RetryOutcome<T>> {
  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let used = 0;
  let lastCode: PortCode = "PORT_PROVIDER_ERROR";
  let lastMessage = "";
  while (used < attempts) {
    used += 1;
    try {
      return { value: await fn(used), attempts: used };
    } catch (err) {
      const code: PortCode =
        err instanceof ProviderError || err instanceof HttpError ? err.code : codeForException(err);
      lastCode = code;
      lastMessage = scrub(err instanceof Error ? err.message : String(err), null);
      options.onFailure?.(code, used, err);
      if (!isRetryable(code)) break;
      if (used < attempts) await sleep(backoffMs(used));
    }
  }
  throw new ProviderError(lastCode, lastMessage || `call failed with ${lastCode}`, {
    role: "unknown",
    model: null,
    attempts: used,
    retryable: isRetryable(lastCode),
  });
}

/**
 * Run one operation against the selected candidate, retrying by code.
 *
 * `attempt` receives the slot, the attempt number and the timeout, and either
 * returns a value or throws a `ProviderError` / an `HttpError` built by `httpError`.
 */
export async function callSlot<T>(
  attemptFn: (ctx: AttemptContext) => Promise<T>,
  options: CallOptions = {},
): Promise<CallOutcome<T>> {
  const role = options.role ?? "llm";
  const started = (options.now ?? Date.now)();
  let slot: ProviderSlot;
  try {
    slot = selectSlot(role, options.tenant ?? undefined, options.capability, options.aspect);
  } catch (err) {
    if (err instanceof SelectionError) {
      throw new ProviderError(err.code, err.message, {
        role,
        model: null,
        attempts: 0,
        retryable: isRetryable(err.code),
      });
    }
    throw err;
  }

  const attempts = Math.max(1, options.attempts ?? DEFAULT_ATTEMPTS);
  const timeoutMs =
    options.timeoutMs ??
    (slot.timeout_sec ? Math.round(slot.timeout_sec * 1000) : DEFAULT_TIMEOUT_MS);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  try {
    const out = await retryByCode((attempt) => attemptFn({ slot, attempt, timeoutMs }), {
      attempts,
      sleep,
    });
    return { value: out.value, slot, attempts: out.attempts, latencyMs: (options.now ?? Date.now)() - started };
  } catch (err) {
    if (err instanceof ProviderError) {
      // Re-raise with the slot's identity: a caller reading the error wants to know
      // which role and model it gave up on, not just the code.
      throw new ProviderError(err.code, err.message, {
        role,
        model: slot.model,
        attempts: err.detail.attempts,
        retryable: err.detail.retryable,
      });
    }
    throw err;
  }
}

/** An HTTP answer we did not want, already normalized. */
export class HttpError extends Error {
  readonly code: PortCode;
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.code = codeForStatus(status);
  }
}

/** fetch with a real deadline; a timeout is a PORT_TIMEOUT, not a hung request. */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (controller.signal.aborted) throw new HttpError(408, `timed out after ${timeoutMs}ms`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
