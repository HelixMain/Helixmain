/**
 * Log scrubbing (MASTER §14 observability): secrets never reach a log line.
 *
 * Defence in depth, three layers already present stay:
 *  - the audit writer only serialises named fields (never values);
 *  - Fastify/pino redact config strips credential headers;
 *  - THIS scrubber runs over any free-form value handed to logging/error
 *    paths (provider error text, upstream bodies, notes), replacing
 *    credential-shaped substrings and any value under a sensitive key.
 * It is not a general PII redactor: card content is kept out of logs by
 * callers never logging it; this layer catches credential shapes and
 * sensitive-keyed values when a caller slips.
 */

const SENSITIVE_KEY = /^(api[-_]?key|authorization|cookie|set-cookie|password|passwd|secret|token|approval[-_]?token|x-api-key)$/i;

// Credential shapes that must never survive into a log line.
const SHAPES: RegExp[] = [
  /hk_(econ|scp)_[A-Za-z0-9_-]+/g,          // approval / scoped-token values
  /hk_[A-Za-z0-9_]{8,}/g,                    // company + operator keys (hk_…)
  /sk_(live|test)_[A-Za-z0-9_-]+/g,          // Stripe secret keys
  /sk-[A-Za-z0-9_-]{8,}/g,                   // OpenAI-style keys
  /(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /"?(x-api-key|api[-_]?key|authorization|cookie|password|secret|token)"?\s*[:=]\s*"?[^\s",}]{4,}"?/gi,
];

export function scrubString(input: string): string {
  let out = input;
  for (const re of SHAPES) out = out.replace(re, (m) => {
    // Keep the label of a `key: value` pair, drop the value.
    const kv = /^([^:=]{1,24}[:=]\s*"?)[^\s",}]{4,}"?$/.exec(m);
    return kv ? `${kv[1]}[redacted]` : "[redacted]";
  });
  return out;
}

export function scrubValue<T>(value: T, depth = 0): T {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return scrubString(value) as T;
  if (typeof value !== "object") return value;
  if (depth > 6) return "[truncated]" as T;
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1)) as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = SENSITIVE_KEY.test(k) ? "[redacted]" : scrubValue(v, depth + 1);
  }
  return out as T;
}
