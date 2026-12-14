/**
 * secretStore.ts — the encrypted provider-credential store (owner decision 2026-12-14).
 *
 * Plaintext JSON is gone. The file at HELIX_SECRETS_ENC_FILE
 * (default /etc/helix/secrets.enc.json, mode 0600) holds only an AES-256-GCM
 * envelope {version, alg, iv, tag, ciphertext} (base64). The 32-byte master
 * key comes from HELIX_SECRETS_KEY (base64 or hex), validated at boot/use.
 * Decryption happens in memory only; no decrypted copy is ever written.
 * Fail closed: missing/invalid key, missing file, or tampered ciphertext
 * means hasCredential=false and resolution refuses naming the ref only —
 * the value is never echoed, and the legacy plaintext file is never read.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";

export class SecretStoreError extends Error {
  code = "secret_store_unavailable";
}

export function encryptedSecretsPath(): string | null {
  const raw = process.env.HELIX_SECRETS_ENC_FILE;
  if (raw !== undefined && raw.trim() === "") return null;
  return raw && raw.trim() ? raw : "/etc/helix/secrets.enc.json";
}

export function masterKey(): Buffer {
  const raw = process.env.HELIX_SECRETS_KEY?.trim();
  if (!raw) throw new SecretStoreError("HELIX_SECRETS_KEY is not set; refusing to resolve secret:// credentials");
  let buf: Buffer | null = null;
  if (/^[0-9a-fA-F]{64}$/.test(raw)) buf = Buffer.from(raw, "hex");
  else {
    try { const b = Buffer.from(raw, "base64"); if (b.length === 32 && b.toString("base64").replace(/=+$/, "") === raw.replace(/=+$/, "")) buf = b; } catch { buf = null; }
  }
  if (!buf || buf.length !== 32) throw new SecretStoreError("HELIX_SECRETS_KEY must decode to exactly 32 bytes (base64 or hex)");
  return buf;
}

export interface EncryptedEnvelope { version: 1; alg: "aes-256-gcm"; iv: string; tag: string; ciphertext: string }

export function encryptPlaintext(plaintext: string, key = masterKey()): EncryptedEnvelope {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return { version: 1, alg: "aes-256-gcm", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ciphertext: ct.toString("base64") };
}

export function decryptEnvelope(env: unknown, key = masterKey()): string {
  const e = env as EncryptedEnvelope;
  if (!e || e.version !== 1 || e.alg !== "aes-256-gcm" || typeof e.iv !== "string" || typeof e.tag !== "string" || typeof e.ciphertext !== "string") {
    throw new SecretStoreError("encrypted secret store envelope is malformed");
  }
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(e.iv, "base64"));
    decipher.setAuthTag(Buffer.from(e.tag, "base64"));
    return Buffer.concat([decipher.update(Buffer.from(e.ciphertext, "base64")), decipher.final()]).toString("utf8");
  } catch {
    throw new SecretStoreError("encrypted secret store could not be decrypted (wrong key or tampered ciphertext)");
  }
}

export function readSecretStore(): RecordSecretMap {
  const file = encryptedSecretsPath();
  if (!file || !fs.existsSync(file)) throw new SecretStoreError(`encrypted secret store not found at ${file ?? "(disabled)"}`);
  let raw: string;
  try { raw = fs.readFileSync(file, "utf8"); } catch { throw new SecretStoreError(`encrypted secret store at ${file} is not readable`); }
  let env: unknown;
  try { env = JSON.parse(raw); } catch { throw new SecretStoreError(`encrypted secret store at ${file} is not valid JSON`); }
  const plain = decryptEnvelope(env);
  let blob: unknown;
  try { blob = JSON.parse(plain); } catch { throw new SecretStoreError("decrypted secret store is not valid JSON"); }
  if (!blob || typeof blob !== "object" || Array.isArray(blob)) throw new SecretStoreError("decrypted secret store must be a JSON object");
  return blob as RecordSecretMap;
}
export type RecordSecretMap = Record<string, string>;

/** Presence only, for dashboard payloads. Fail closed on any store problem. */
export function hasSecretRef(ref: string): boolean {
  try { const v = readSecretStore()[ref]; return typeof v === "string" && v !== ""; }
  catch { return false; }
}

/** Resolve a secret:// ref in memory; refusal names the ref, never a value. */
export function resolveSecretRef(ref: string): string {
  let store: RecordSecretMap;
  try { store = readSecretStore(); }
  catch (e) { throw new SecretStoreError(`${(e as Error).message} (ref ${ref})`); }
  const v = store[ref];
  if (typeof v !== "string" || v === "") throw new SecretStoreError(`secret ref ${ref} did not resolve in the encrypted store`);
  return v;
}

/** Write an encrypted store (migration/tooling/tests). Mode 0600, atomic. */
export function writeEncryptedStore(map: RecordSecretMap, file = encryptedSecretsPath()): string {
  if (!file) throw new SecretStoreError("HELIX_SECRETS_ENC_FILE is disabled");
  const env = encryptPlaintext(JSON.stringify(map));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(env, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return file;
}
