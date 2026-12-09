/**
 * holdExecutor.ts — turns approved holds into real actions (HM-3, email first).
 *
 * Loop: ask SparkGatekeeper for approved holds that have a signed approval
 * receipt and no executor yet (GET /executions/pending), claim one
 * (POST /held/:id/claim, succeeds once per hold), do the action, and record
 * the outcome (POST /held/:id/execution).
 *
 * Rules:
 *  - Nothing runs without the gatekeeper's claim, and a claim only exists for
 *    a hold approved through the passkey ceremony (signed receipt).
 *  - Email goes out through Resend (https://resend.com) only when both
 *    RESEND_API_KEY and HELIX_EMAIL_FROM are set. Otherwise the hold is
 *    recorded as `refused` with "no sender configured". Nothing is simulated.
 *  - `sent` is recorded only with the provider's real message id.
 *  - No retries after a claim: a failed send is recorded `failed`, so a
 *    timeout can never turn into a double send.
 *  - Holds for tools with no executor yet are left alone.
 *
 * Env:
 *   HOLD_EXECUTOR=on       start the polling loop with the API (off by default)
 *   HOLD_EXECUTOR_INTERVAL_MS  poll interval, default 15000
 *   RESEND_API_KEY, HELIX_EMAIL_FROM   email sender (see Bino decision D5)
 *   RESEND_API_BASE        override for tests only, default https://api.resend.com
 *   SPARK_GATEKEEPER_URL   see holdQueue.ts
 */
import { gatekeeperBaseUrl } from "./holdQueue";

export const EMAIL_TOOLS = new Set(["email.send", "sales.send_email"]);
const WORKER_ID = "dna-foundry-api/holdExecutor";

export interface PendingExecution {
  id: string;
  org_id: string;
  action_id: string;
  action_json: string;
  approval_receipt_id: string;
}

export type Outcome =
  | { holdId: string; status: "sent"; provider: string; providerMessageId: string }
  | { holdId: string; status: "refused" | "failed"; provider: string | null; detail: string }
  | { holdId: string; status: "skipped"; detail: string };

export interface EmailConfig {
  provider: "resend";
  apiKey: string;
  from: string;
  apiBase: string;
}

/** The configured email sender, or null when it is not configured. */
export function emailConfig(env: NodeJS.ProcessEnv = process.env): EmailConfig | null {
  const apiKey = env.RESEND_API_KEY?.trim();
  const from = env.HELIX_EMAIL_FROM?.trim();
  if (!apiKey || !from) return null;
  return {
    provider: "resend",
    apiKey,
    from,
    apiBase: (env.RESEND_API_BASE || "https://api.resend.com").replace(/\/+$/, ""),
  };
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

interface EmailArgs { to: string; subject: string; body: string }

function emailArgs(action: unknown): EmailArgs | null {
  const a = (action as { arguments?: unknown; payload?: unknown } | null) ?? null;
  const args = (a?.arguments ?? a?.payload) as Record<string, unknown> | undefined;
  if (!args || typeof args !== "object") return null;
  const { to, subject, body } = args;
  if (typeof to !== "string" || !EMAIL_RE.test(to.trim())) return null;
  if (typeof subject !== "string" || !subject.trim()) return null;
  if (typeof body !== "string" || !body.trim()) return null;
  return { to: to.trim(), subject, body };
}

async function gk(pathname: string, init?: RequestInit): Promise<Response> {
  return fetch(`${gatekeeperBaseUrl()}${pathname}`, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
  });
}

async function record(
  holdId: string,
  body: { status: "sent" | "refused" | "failed"; provider?: string | null; provider_message_id?: string; detail?: string },
): Promise<void> {
  const res = await gk(`/held/${encodeURIComponent(holdId)}/execution`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`recording execution for ${holdId} failed: HTTP ${res.status} ${t.slice(0, 200)}`);
  }
}

async function sendViaResend(
  cfg: EmailConfig,
  args: EmailArgs,
  idempotencyKey: string,
): Promise<{ id: string } | { error: string }> {
  let res: Response;
  try {
    res = await fetch(`${cfg.apiBase}/emails`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
        // The gatekeeper's execution id: Resend drops a repeat within 24h.
        "Idempotency-Key": idempotencyKey,
      },
      body: JSON.stringify({ from: cfg.from, to: [args.to], subject: args.subject, text: args.body }),
    });
  } catch (e) {
    return { error: `resend unreachable: ${e instanceof Error ? e.message : String(e)}` };
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) return { error: `resend HTTP ${res.status}: ${text.slice(0, 300)}` };
  let id: unknown;
  try { id = (JSON.parse(text) as { id?: unknown }).id; } catch { /* handled below */ }
  if (typeof id !== "string" || !id) return { error: "resend answered without a message id" };
  return { id };
}

/** Execute one pending hold. Exported for tests. */
export async function executeOne(p: PendingExecution, env: NodeJS.ProcessEnv = process.env): Promise<Outcome> {
  let action: { tool?: unknown } | null = null;
  try { action = JSON.parse(p.action_json); } catch { /* not JSON */ }
  const tool = typeof action?.tool === "string" ? action.tool : null;
  if (!tool || !EMAIL_TOOLS.has(tool)) {
    return { holdId: p.id, status: "skipped", detail: `no executor for tool ${tool ?? "(none)"}` };
  }

  const claim = await gk(`/held/${encodeURIComponent(p.id)}/claim`, {
    method: "POST",
    body: JSON.stringify({ worker_id: WORKER_ID }),
  });
  if (claim.status === 409) {
    return { holdId: p.id, status: "skipped", detail: "already claimed or not approved" };
  }
  if (!claim.ok) throw new Error(`claim ${p.id} failed: HTTP ${claim.status}`);
  const claimed = (await claim.json().catch(() => ({}))) as { execution_id?: unknown };
  const executionId = typeof claimed.execution_id === "string" ? claimed.execution_id : p.id;

  const cfg = emailConfig(env);
  if (!cfg) {
    const detail = "no sender configured (set RESEND_API_KEY and HELIX_EMAIL_FROM)";
    await record(p.id, { status: "refused", provider: null, detail });
    return { holdId: p.id, status: "refused", provider: null, detail };
  }
  const args = emailArgs(action);
  if (!args) {
    const detail = "invalid email arguments (need to, subject, body)";
    await record(p.id, { status: "refused", provider: cfg.provider, detail });
    return { holdId: p.id, status: "refused", provider: cfg.provider, detail };
  }

  const sent = await sendViaResend(cfg, args, executionId);
  if ("error" in sent) {
    await record(p.id, { status: "failed", provider: cfg.provider, detail: sent.error });
    return { holdId: p.id, status: "failed", provider: cfg.provider, detail: sent.error };
  }
  await record(p.id, { status: "sent", provider: cfg.provider, provider_message_id: sent.id });
  return { holdId: p.id, status: "sent", provider: cfg.provider, providerMessageId: sent.id };
}

/** One pass over the pending list. */
export async function runOnce(env: NodeJS.ProcessEnv = process.env): Promise<Outcome[]> {
  const res = await gk("/executions/pending");
  if (!res.ok) throw new Error(`GET /executions/pending failed: HTTP ${res.status}`);
  const pending = (await res.json()) as PendingExecution[];
  const out: Outcome[] = [];
  for (const p of pending) out.push(await executeOne(p, env));
  return out;
}

/** Start the loop if HOLD_EXECUTOR=on. Returns a stop function, or null. */
export function startHoldExecutor(
  log: { info: (o: unknown, m?: string) => void; warn: (o: unknown, m?: string) => void },
  env: NodeJS.ProcessEnv = process.env,
): (() => void) | null {
  if (env.HOLD_EXECUTOR !== "on") {
    log.info({ holdExecutor: "off" }, "hold executor off (set HOLD_EXECUTOR=on to execute approved holds)");
    return null;
  }
  const every = Number(env.HOLD_EXECUTOR_INTERVAL_MS) || 15_000;
  log.info(
    { holdExecutor: "on", every, email: emailConfig(env) ? "resend" : "not configured" },
    "hold executor started",
  );
  let busy = false;
  const t = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      for (const o of await runOnce(env)) if (o.status !== "skipped") log.info({ execution: o }, "hold executed");
    } catch (e) {
      log.warn({ err: e instanceof Error ? e.message : String(e) }, "hold executor pass failed");
    } finally {
      busy = false;
    }
  }, every);
  return () => clearInterval(t);
}
