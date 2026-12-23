/**
 * Secret-material scan shared by directory validation.
 * Mirrors card-protocol implementations/typescript/src/provider-ports.ts.
 */
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----/, "pem-private-key"],
  [/\bsk-[A-Za-z0-9_-]{16,}/, "sk-prefixed-key"],
  [/\bsk_(live|test)_[A-Za-z0-9]{8,}/, "stripe-secret-key"],
  [/\bAKIA[0-9A-Z]{16}\b/, "aws-access-key-id"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/, "github-token"],
  [/\bxox[abposr]-[A-Za-z0-9-]{8,}/, "slack-token"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "google-api-key"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./, "jwt"],
  [/\bBearer\s+[A-Za-z0-9._-]{10,}/, "bearer-token"],
  [/\b[bB]asic\s+[A-Za-z0-9+/=]{12,}/, "basic-auth-blob"],
  [/\bAccountKey=[A-Za-z0-9+/=]{20,}/, "azure-account-key"],
];

const SECRET_KEY_RE =
  /^(api_?key|secret|client_secret|token|access_token|refresh_token|password|passwd|private_key|secret_key|access_key|session_key|credentials?)$/i;
const SECRET_CONTEXT_RE = /(?:^|[._-])secret(?:[._-]|$)|(?:^|[._-])private_key(?:$|[._-])/i;

export function secretKind(value: unknown): string | null {
  if (typeof value !== "string") return null;
  for (const [re, name] of SECRET_PATTERNS) if (re.test(value)) return name;
  return null;
}

export function looksLikeSecret(value: unknown): boolean {
  return secretKind(value) !== null;
}

/** Deep scan for secret material. Returns paths only, never values. */
export function findSecretMaterial(value: unknown, path = "$"): string[] {
  const out: string[] = [];
  const walk = (node: unknown, at: string): void => {
    if (typeof node === "string") {
      const kind = secretKind(node);
      if (kind) out.push(`${at}: secret-like value (${kind})`);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((v, idx) => walk(v, `${at}[${idx}]`));
      return;
    }
    if (node && typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        const child = at === "$" ? `$.${k}` : `${at}.${k}`;
        if (SECRET_KEY_RE.test(k) && typeof v === "string" && v.length > 0) {
          out.push(`${child}: secret-bearing key`);
        } else if (SECRET_CONTEXT_RE.test(k) && typeof v === "string" && v.length > 0) {
          out.push(`${child}: secret-bearing key`);
        }
        walk(v, child);
      }
    }
  };
  walk(value, path);
  return out;
}
