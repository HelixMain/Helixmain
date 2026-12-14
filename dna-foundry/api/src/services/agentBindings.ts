/**
 * agentBindings — which agent is bound to which company, and to WHICH CARD.
 *
 * The contract (`agent-os/contracts/openbot-agent-binding.json`) requires
 * `card_version` + `card_hash` on every binding, and that is the whole point of
 * this store: an agent grounded on a card that has since changed is not "fine",
 * it is stale, and stale must be a state a caller can see rather than a silent
 * difference no one reads.
 *
 * Rules that come from the contract, not from taste:
 *   - a binding carries a card hash: with no card there is nothing to bind to;
 *   - `stale` is computed on read from the card on disk, never stored, so it
 *     cannot go out of date itself;
 *   - `revoked` and `paused` are decisions, so they win over `stale`: saying an
 *     agent is paused is more useful than saying its card moved;
 *   - refreshing re-captures version + hash and returns the binding to `active`;
 *     it never rewrites history for another company or another binding.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { createRequire } from "module";

const loadCompiler = createRequire(__filename);
const COMPILER_DIST = path.resolve(__dirname, "../../../compiler/dist/index.js");

interface CompilerApi {
  cardHash(card: unknown): string;
}

function cardHashOf(card: unknown): string {
  try {
    return (loadCompiler(COMPILER_DIST) as CompilerApi).cardHash(card);
  } catch {
    throw new Error(`compiler not built at ${COMPILER_DIST} — run: cd dna-foundry/compiler && npm run build`);
  }
}

export const RUNTIMES = ["openbot", "acp-custom", "helix-agent", "agent-voice", "agent-phone"] as const;
export const ROLES = ["front-desk", "sales", "content", "owner-manager"] as const;
export const CHANNELS = ["messaging", "phone", "video", "transaction"] as const;

export type BindingStatus = "active" | "paused" | "stale" | "revoked";

export const BINDING_VERSION = 1;

export interface AgentBinding {
  /** Readable version of this record. Required by the contract: a consumer must be
   *  able to see which shape it is reading, and refuse one it does not know. */
  version: 1;
  binding_id: string;
  company_id: string;
  agent_id: string;
  runtime: (typeof RUNTIMES)[number];
  role: (typeof ROLES)[number];
  card_version: number;
  card_hash: string;
  channels: (typeof CHANNELS)[number][];
  status: BindingStatus;
  created_at: string;
  updated_at?: string;
}

export interface CardSnapshot {
  card_id: string;
  version: number;
  hash: string;
}

export type StoreResult<T> = { ok: true; value: T; created?: boolean } | { ok: false; code: number; error: string };

function bindingsDir(root: string, companyId: string): string {
  return path.join(root, companyId, "agent-bindings");
}

function bindingPath(root: string, companyId: string, bindingId: string): string {
  if (!/^bind_[a-z0-9]{8,}$/.test(bindingId)) throw new Error("invalid binding id");
  return path.join(bindingsDir(root, companyId), `${bindingId}.json`);
}

function companySlug(value: string): boolean {
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(value);
}

/** Read the company's card as it is RIGHT NOW. Absent means "nothing to bind to". */
export function currentCard(root: string, companyId: string): CardSnapshot | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(path.join(root, companyId, "card.json"), "utf8");
  } catch {
    return undefined;
  }
  let card: { id?: string; version?: number };
  try {
    card = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return {
    card_id: String(card.id ?? ""),
    version: Number(card.version ?? 1),
    hash: cardHashOf(card),
  };
}

/**
 * Recompute the visible status. `stale` is derived, so a card edit is reflected
 * on the next read without any background job and without rewriting every file.
 */
export function statusOf(binding: AgentBinding, card: CardSnapshot | undefined): BindingStatus {
  if (binding.status === "revoked" || binding.status === "paused") return binding.status;
  if (!card) return "stale";
  if (card.hash !== binding.card_hash) return "stale";
  return "active";
}

export function withStatus(root: string, binding: AgentBinding): AgentBinding {
  return { ...binding, status: statusOf(binding, currentCard(root, binding.company_id)) };
}

function writeAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** A stored record that is not the shape the contract describes. */
export class BindingRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BindingRecordError";
  }
}

function readBinding(file: string): AgentBinding | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let binding: AgentBinding;
  try {
    binding = JSON.parse(raw) as AgentBinding;
  } catch {
    return undefined;
  }
  // Fail closed on the version, because that is the one field whose absence or
  // wrongness means we are reading a shape we do not know. Silently treating it as
  // v1 is how a future shape changes a consumer without anyone deciding it should.
  if (binding.version !== BINDING_VERSION) {
    throw new BindingRecordError(
      `${file} is version ${JSON.stringify(binding.version)}, this build reads version ${BINDING_VERSION}`,
    );
  }
  return binding;
}

export function listBindings(root: string, companyId: string): AgentBinding[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(bindingsDir(root, companyId)).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .map((n) => readBinding(path.join(bindingsDir(root, companyId), n)))
    .filter((b): b is AgentBinding => Boolean(b) && b!.company_id === companyId)
    .map((b) => withStatus(root, b))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export function getBinding(root: string, companyId: string, bindingId: string): AgentBinding | undefined {
  if (!companySlug(companyId)) return undefined;
  let file: string;
  try {
    file = bindingPath(root, companyId, bindingId);
  } catch {
    return undefined;
  }
  const binding = readBinding(file);
  // A binding file that names another company is not this company's to serve,
  // even if it sits in this directory.
  if (!binding || binding.company_id !== companyId) return undefined;
  return withStatus(root, binding);
}

export interface BindInput {
  agent_id?: string;
  runtime?: string;
  role?: string;
  channels?: string[];
  now?: string;
}

/**
 * Create or update the binding for (company, agent_id, runtime).
 *
 * One agent + one runtime = one binding: a second POST updates what that agent is
 * allowed to do instead of accumulating duplicates that each claim a card version.
 */
export function bindAgent(root: string, companyId: string, input: BindInput): StoreResult<AgentBinding> {
  if (!companySlug(companyId)) return { ok: false, code: 400, error: "invalid company id" };

  const card = currentCard(root, companyId);
  if (!card) {
    return { ok: false, code: 409, error: "company has no card to bind an agent to" };
  }

  const agent_id = String(input.agent_id ?? "").trim();
  if (!agent_id || agent_id.length > 96) return { ok: false, code: 400, error: "agent_id is required (max 96 chars)" };

  const runtime = String(input.runtime ?? "");
  if (!(RUNTIMES as readonly string[]).includes(runtime)) {
    return { ok: false, code: 400, error: `runtime must be one of ${RUNTIMES.join(", ")}` };
  }
  const role = String(input.role ?? "");
  if (!(ROLES as readonly string[]).includes(role)) {
    return { ok: false, code: 400, error: `role must be one of ${ROLES.join(", ")}` };
  }
  const channels = Array.isArray(input.channels) ? [...new Set(input.channels.map(String))] : [];
  if (channels.length === 0) return { ok: false, code: 400, error: "at least one channel is required" };
  const unknown = channels.filter((c) => !(CHANNELS as readonly string[]).includes(c));
  if (unknown.length) return { ok: false, code: 400, error: `unknown channels: ${unknown.join(", ")}` };

  const now = input.now ?? new Date().toISOString();
  const existing = listBindings(root, companyId).find(
    (b) => b.agent_id === agent_id && b.runtime === runtime && b.status !== "revoked",
  );

  if (existing) {
    const updated: AgentBinding = {
      ...existing,
      role: role as AgentBinding["role"],
      channels: channels as AgentBinding["channels"],
      // Re-posting is also a re-bind: the binding points at the card as it is now.
      card_version: card.version,
      card_hash: card.hash,
      status: "active",
      updated_at: now,
    };
    writeAtomic(bindingPath(root, companyId, updated.binding_id), updated);
    return { ok: true, value: withStatus(root, updated), created: false };
  }

  const binding: AgentBinding = {
    version: BINDING_VERSION,
    binding_id: `bind_${crypto.randomBytes(9).toString("hex")}`,
    company_id: companyId,
    agent_id,
    runtime: runtime as AgentBinding["runtime"],
    role: role as AgentBinding["role"],
    card_version: card.version,
    card_hash: card.hash,
    channels: channels as AgentBinding["channels"],
    status: "active",
    created_at: now,
  };
  writeAtomic(bindingPath(root, companyId, binding.binding_id), binding);
  return { ok: true, value: withStatus(root, binding), created: true };
}

/** Point the binding at the card as it is now. Returns 404 when there is nothing to refresh. */
export function refreshBinding(root: string, companyId: string, bindingId: string, now = new Date().toISOString()): StoreResult<AgentBinding> {
  const binding = getBinding(root, companyId, bindingId);
  if (!binding) return { ok: false, code: 404, error: "binding not found" };
  if (binding.status === "revoked") return { ok: false, code: 409, error: "a revoked binding cannot be refreshed; bind the agent again" };
  const card = currentCard(root, companyId);
  if (!card) return { ok: false, code: 409, error: "company has no card to refresh against" };

  const updated: AgentBinding = {
    ...binding,
    card_version: card.version,
    card_hash: card.hash,
    status: "active",
    updated_at: now,
  };
  writeAtomic(bindingPath(root, companyId, bindingId), updated);
  return { ok: true, value: withStatus(root, updated) };
}

/** Revoke, keeping the record: an agent that was once allowed is history, not nothing. */
export function revokeBinding(root: string, companyId: string, bindingId: string, now = new Date().toISOString()): StoreResult<AgentBinding> {
  const binding = getBinding(root, companyId, bindingId);
  if (!binding) return { ok: false, code: 404, error: "binding not found" };
  const updated: AgentBinding = { ...binding, status: "revoked", updated_at: now };
  writeAtomic(bindingPath(root, companyId, bindingId), updated);
  return { ok: true, value: updated };
}
