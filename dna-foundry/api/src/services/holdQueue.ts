/**
 * holdQueue.ts — the one hand-off from the DNA Foundry API to SparkGatekeeper.
 *
 * Every outward action (email, social post, content publish, sales outreach) is
 * sent here as an `agent-os/contracts/action-proposal.json` document and lands
 * in the gatekeeper's hold queue via `POST /hold`. Nothing is sent or published
 * by this module; it only asks for a human's approval.
 *
 * If the gatekeeper is unreachable or answers without a hold id, this THROWS.
 * Callers must never fall back to sending directly or invent a hold id.
 *
 * Env:
 *   SPARK_GATEKEEPER_URL  base URL, default http://127.0.0.1:9100
 */
import { randomBytes } from "node:crypto";

export type Risk = "low" | "medium" | "high";

/** agent-os/contracts/action-proposal.json (+ optional card grounding, plan §3.1). */
export interface ActionProposal {
  id: string;
  organization_id: string;
  agent_id: string;
  task_id: string;
  capability: string;
  tool: string;
  target: string;
  operation: string;
  risk: Risk;
  arguments?: Record<string, unknown>;
  estimated_cost_usd?: number;
  proposed_at?: string;
  card_id?: string;
  card_version?: number;
  acting_hash?: string;
}

export interface HoldReceipt {
  holdId: string;
  actionId: string;
}

export function gatekeeperBaseUrl(): string {
  return (process.env.SPARK_GATEKEEPER_URL || "http://127.0.0.1:9100").replace(/\/+$/, "");
}

/** `act_` + 16 lowercase hex chars; matches ^act_[a-z0-9]{8,}$. */
export function newActionId(): string {
  return `act_${randomBytes(8).toString("hex")}`;
}

/** One-off task id for a submission that is not part of a larger task. */
export function newTaskId(): string {
  return `tsk_${randomBytes(8).toString("hex")}`;
}

export interface ProposalInput {
  companyId: string;
  capability: string;
  tool: string;
  target: string;
  operation: string;
  risk: Risk;
  arguments: Record<string, unknown>;
  agentId?: string;
  taskId?: string;
  card?: { id?: unknown; version?: unknown; acting_hash?: unknown } | null;
}

/** Build a contract-shaped proposal. Card fields are copied only when present. */
export function buildProposal(input: ProposalInput): ActionProposal {
  const p: ActionProposal = {
    id: newActionId(),
    organization_id: input.companyId,
    agent_id: input.agentId ?? "dna-foundry-api",
    task_id: input.taskId ?? newTaskId(),
    capability: input.capability,
    tool: input.tool,
    target: input.target,
    operation: input.operation,
    risk: input.risk,
    arguments: input.arguments,
    proposed_at: new Date().toISOString(),
  };
  const c = input.card;
  if (c && typeof c.id === "string" && c.id) p.card_id = c.id;
  if (c && typeof c.version === "number") p.card_version = c.version;
  if (c && typeof c.acting_hash === "string" && c.acting_hash) p.acting_hash = c.acting_hash;
  return p;
}

/** POST the proposal to the gatekeeper's /hold. Throws on any failure. */
export async function submitHold(proposal: ActionProposal): Promise<HoldReceipt> {
  const url = `${gatekeeperBaseUrl()}/hold`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(proposal),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`SparkGatekeeper unreachable at ${url}; action NOT submitted. ${msg}`);
  }

  if (res.status !== 202) {
    const body = await res.text().catch(() => "");
    throw new Error(`SparkGatekeeper /hold returned HTTP ${res.status}: ${body.slice(0, 500)}`);
  }

  const json = (await res.json().catch(() => ({}))) as { hold_id?: unknown; action_id?: unknown };
  if (typeof json.hold_id !== "string" || !json.hold_id) {
    throw new Error("SparkGatekeeper /hold response has no hold_id; action NOT submitted.");
  }
  return { holdId: json.hold_id, actionId: proposal.id };
}
