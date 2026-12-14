/**
 * credentials.ts — provider credentials as REFERENCES, never as values.
 *
 * A settings file that holds `sk-…` is a settings file that has to be treated as a
 * secret forever: it cannot be backed up, copied to a colleague, shown in a diff, or
 * read by a dashboard without the value crossing a boundary it should not cross.
 *
 * So the files hold a reference and this module resolves it when a call needs it:
 *
 *   env:OPENAI_API_KEY              an environment variable
 *   file:/etc/helix/secrets.json#providers.openai   a 0600 file, optional dotted path
 *   vault:helix/acme#openai         a vault item (adapter must be configured)
 *   kms:alias/openai                a KMS key (adapter must be configured)
 *
 * Two rules, both fail-closed:
 *
 * 1. A value that is not a reference is REFUSED, not guessed at. There is no
 *    heuristic that rescues something starting with `sk-`, because a heuristic that
 *    recognises today's key prefixes is a heuristic that misses tomorrow's.
 * 2. A refusal names the field and never echoes the value. A validation error that
 *    quotes the secret has just copied it into a log.
 *
 * `vault:` and `kms:` are accepted by the parser and refused by the resolver until an
 * adapter exists: refusing them is honest, accepting and returning undefined is not.
 */
import { readFileSync } from "fs";

export type RefKind = "env" | "file" | "vault" | "kms";

export const REF_KINDS: readonly RefKind[] = ["env", "file", "vault", "kms"] as const;

/** Shown in every refusal, so the reader knows the valid shapes without a doc. */
export const REF_HELP = "env:NAME, file:/abs/path[#dotted.path], vault:item#field, kms:key-id";

export interface CredentialRef {
  kind: RefKind;
  /** env var name, absolute path, vault item, or kms key id. */
  target: string;
  /** dotted path inside a JSON file, or the field inside a vault item. */
  field?: string;
  /** The reference as written, so an error can name it without naming a secret. */
  raw: string;
}

export class CredentialRefError extends Error {
  /** Dotted path of the thing that is wrong, e.g. `keys.openai`. */
  readonly field: string;
  constructor(field: string, reason: string) {
    super(`${field} ${reason}`);
    this.name = "CredentialRefError";
    this.field = field;
  }
}

export class CredentialUnresolvedError extends Error {
  readonly field: string;
  readonly kind: RefKind;
  constructor(field: string, kind: RefKind, reason: string) {
    super(`${field} (${kind} reference) ${reason}`);
    this.name = "CredentialUnresolvedError";
    this.field = field;
    this.kind = kind;
  }
}

const REF_RE = /^(env|file|vault|kms):(.+)$/;

/**
 * Parse a reference. Throws rather than returning null: a caller that gets a value
 * back can store it, and "store whatever string arrived" is the bug this file exists
 * to prevent.
 *
 * `field` is the dotted location for the error message (e.g. `keys.openai`). The
 * value itself is never included, not even a prefix: a 4-character prefix of a key is
 * still a fact about the key.
 */
export function parseRef(value: unknown, field: string): CredentialRef {
  if (typeof value !== "string" || value.trim() === "") {
    throw new CredentialRefError(field, `must be a credential reference (${REF_HELP})`);
  }
  const raw = value.trim();
  const m = REF_RE.exec(raw);
  if (!m) {
    // No scheme: this is a literal. Say so plainly and say no more.
    throw new CredentialRefError(
      field,
      `must be a credential reference (${REF_HELP}); a literal value is refused and was not stored`,
    );
  }
  const kind = m[1] as RefKind;
  const rest = m[2];

  if (kind === "env") {
    if (!/^[A-Z][A-Z0-9_]*$/.test(rest)) {
      throw new CredentialRefError(field, `env reference must name an UPPER_SNAKE variable, got ${maskName(rest)}`);
    }
    return { kind, target: rest, raw };
  }

  if (kind === "file") {
    const [path, fragment] = splitFragment(rest);
    if (!path.startsWith("/")) {
      throw new CredentialRefError(field, "file reference must be an absolute path");
    }
    if (path.includes("..")) {
      throw new CredentialRefError(field, "file reference must not walk up with ..");
    }
    return { kind, target: path, field: fragment || undefined, raw };
  }

  // vault:item#field and kms:key-id
  const [target, fragment] = splitFragment(rest);
  if (!target.trim()) throw new CredentialRefError(field, `${kind} reference is missing its target`);
  if (kind === "vault" && !fragment) {
    throw new CredentialRefError(field, "vault reference must name a field: vault:item#field");
  }
  return { kind, target: target.trim(), field: fragment || undefined, raw };
}

function splitFragment(rest: string): [string, string | undefined] {
  const i = rest.indexOf("#");
  if (i < 0) return [rest, undefined];
  return [rest.slice(0, i), rest.slice(i + 1)];
}

/** A name we are allowed to echo: it identifies the slot, not the secret. */
function maskName(name: string): string {
  return /^[A-Za-z0-9_.:-]{1,64}$/.test(name) ? JSON.stringify(name) : "<unprintable>";
}

export interface ResolveOptions {
  /** Dotted field for errors, e.g. `keys.openai`. */
  field: string;
  /** Injectable for tests; defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Injectable for tests; defaults to fs.readFileSync. */
  readFile?: (path: string) => string;
}

/**
 * Resolve a reference to a secret. Call this at the moment of use, never at load:
 * a value held in a settings object is a value held in memory, in a debug dump, and
 * in whatever logs the object.
 */
export function resolveRef(ref: CredentialRef, opts: ResolveOptions): string {
  const env = opts.env ?? process.env;
  if (ref.kind === "env") {
    const v = env[ref.target];
    if (!v) {
      throw new CredentialUnresolvedError(opts.field, "env", `names ${ref.target}, which is not set`);
    }
    return v;
  }
  if (ref.kind === "file") {
    let raw: string;
    try {
      raw = (opts.readFile ?? defaultReadFile)(ref.target);
    } catch {
      throw new CredentialUnresolvedError(opts.field, "file", `cannot read ${ref.target}`);
    }
    if (!ref.field) {
      const v = raw.trim();
      if (!v) throw new CredentialUnresolvedError(opts.field, "file", `${ref.target} is empty`);
      return v;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new CredentialUnresolvedError(opts.field, "file", `${ref.target} is not JSON, so ${ref.field} cannot be read`);
    }
    const v = walk(parsed, ref.field);
    if (typeof v !== "string" || !v) {
      throw new CredentialUnresolvedError(opts.field, "file", `${ref.target} has no string at ${ref.field}`);
    }
    return v;
  }
  // vault: / kms: — parsed, deliberately not resolved.
  throw new CredentialUnresolvedError(
    opts.field,
    ref.kind,
    "is understood but this process has no adapter for it, so the call is refused rather than sent without a credential",
  );
}

function defaultReadFile(path: string): string {
  return readFileSync(path, "utf8");
}

function walk(obj: unknown, dotted: string): unknown {
  return dotted.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object" && key in (acc as Record<string, unknown>)) {
      return (acc as Record<string, unknown>)[key];
    }
    return undefined;
  }, obj);
}

/** What the UI may show: the shape of the reference, never a secret. */
export function describeRef(ref: CredentialRef): { kind: RefKind; target: string; field?: string } {
  return ref.field
    ? { kind: ref.kind, target: ref.target, field: ref.field }
    : { kind: ref.kind, target: ref.target };
}

/** True when the string is a well-formed reference of any kind. */
export function isRef(value: unknown): boolean {
  try {
    parseRef(value, "value");
    return true;
  } catch {
    return false;
  }
}

/** For logs. Anything that looks like a secret becomes one word. */
export function redact(value: unknown): string {
  if (typeof value !== "string" || value === "") return "[redacted]";
  return "[redacted]";
}
