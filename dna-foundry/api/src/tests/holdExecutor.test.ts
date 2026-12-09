/**
 * holdExecutor (HM-3): approved holds → real email through Resend, or an
 * explicit refusal. The gatekeeper and Resend are local fakes here; the
 * gatekeeper's claim/record rules are tested in spark-gatekeeper/tests/executions.rs.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { emailConfig, runOnce } from "../services/holdExecutor";

interface Seen { method: string; url: string; headers: IncomingMessage["headers"]; body: any }

async function serve(handler: (s: Seen) => { status: number; body: unknown }): Promise<{ server: Server; url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const s: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : null };
      seen.push(s);
      const out = handler(s);
      res.writeHead(out.status, { "content-type": "application/json" });
      res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

function pending(id: string, tool: string, args: Record<string, unknown>) {
  return {
    id, org_id: "org_test", action_id: `act_${id}0000000`, approval_receipt_id: `r-${id}`,
    action_json: JSON.stringify({ id: `act_${id}0000000`, tool, arguments: args }),
  };
}

function fakeGatekeeper(items: unknown[]) {
  return serve((s) => {
    if (s.method === "GET" && s.url === "/executions/pending") return { status: 200, body: items };
    if (s.method === "POST" && s.url.endsWith("/claim")) return { status: 200, body: { status: "claimed", execution_id: "exec_test1" } };
    if (s.method === "POST" && s.url.endsWith("/execution")) return { status: 200, body: { ...s.body } };
    return { status: 404, body: "not found" };
  });
}

const email = { to: "owner@example.com", subject: "Your digest", body: "Hello" };

test("emailConfig is null unless both key and from are set", () => {
  assert.equal(emailConfig({}), null);
  assert.equal(emailConfig({ RESEND_API_KEY: "k" }), null);
  assert.equal(emailConfig({ HELIX_EMAIL_FROM: "a@b.co" }), null);
  assert.equal(emailConfig({ RESEND_API_KEY: "k", HELIX_EMAIL_FROM: "a@b.co" })?.provider, "resend");
});

test("no sender configured: hold is claimed and recorded refused, nothing sent", async () => {
  const gk = await fakeGatekeeper([pending("a1", "email.send", email)]);
  process.env.SPARK_GATEKEEPER_URL = gk.url;
  try {
    const out = await runOnce({});
    assert.equal(out.length, 1);
    assert.equal(out[0].status, "refused");
    const rec = gk.seen.find((s) => s.url.endsWith("/execution"));
    assert.ok(rec);
    assert.equal(rec.body.status, "refused");
    assert.match(rec.body.detail, /no sender configured/);
    assert.equal(rec.body.provider, null);
  } finally {
    gk.server.close();
  }
});

test("configured: sends through Resend and records the real message id", async () => {
  const gk = await fakeGatekeeper([pending("b1", "sales.send_email", email)]);
  const resend = await serve(() => ({ status: 200, body: { id: "49a3999c-real-id" } }));
  process.env.SPARK_GATEKEEPER_URL = gk.url;
  try {
    const out = await runOnce({ RESEND_API_KEY: "re_test", HELIX_EMAIL_FROM: "Helix <helix@example.com>", RESEND_API_BASE: resend.url });
    assert.deepEqual(out[0], { holdId: "b1", status: "sent", provider: "resend", providerMessageId: "49a3999c-real-id" });
    const call = resend.seen[0];
    assert.equal(call.url, "/emails");
    assert.equal(call.headers.authorization, "Bearer re_test");
    assert.equal(call.headers["idempotency-key"], "exec_test1");
    assert.deepEqual(call.body, { from: "Helix <helix@example.com>", to: ["owner@example.com"], subject: "Your digest", text: "Hello" });
    const rec = gk.seen.find((s) => s.url.endsWith("/execution"));
    assert.deepEqual(rec?.body, { status: "sent", provider: "resend", provider_message_id: "49a3999c-real-id" });
  } finally {
    gk.server.close();
    resend.server.close();
  }
});

test("provider error is recorded failed, never sent", async () => {
  const gk = await fakeGatekeeper([pending("c1", "email.send", email)]);
  const resend = await serve(() => ({ status: 422, body: { message: "domain not verified" } }));
  process.env.SPARK_GATEKEEPER_URL = gk.url;
  try {
    const out = await runOnce({ RESEND_API_KEY: "re_test", HELIX_EMAIL_FROM: "h@example.com", RESEND_API_BASE: resend.url });
    assert.equal(out[0].status, "failed");
    const rec = gk.seen.find((s) => s.url.endsWith("/execution"));
    assert.equal(rec?.body.status, "failed");
    assert.match(rec?.body.detail, /422/);
  } finally {
    gk.server.close();
    resend.server.close();
  }
});

test("bad arguments are refused before any send", async () => {
  const gk = await fakeGatekeeper([pending("d1", "email.send", { to: "not-an-email", subject: "x", body: "y" })]);
  const resend = await serve(() => ({ status: 200, body: { id: "should-not-happen" } }));
  process.env.SPARK_GATEKEEPER_URL = gk.url;
  try {
    const out = await runOnce({ RESEND_API_KEY: "re_test", HELIX_EMAIL_FROM: "h@example.com", RESEND_API_BASE: resend.url });
    assert.equal(out[0].status, "refused");
    assert.equal(resend.seen.length, 0);
  } finally {
    gk.server.close();
    resend.server.close();
  }
});

test("tools without an executor are left alone (not claimed)", async () => {
  const gk = await fakeGatekeeper([pending("e1", "social.post", { content: "hi" })]);
  process.env.SPARK_GATEKEEPER_URL = gk.url;
  try {
    const out = await runOnce({ RESEND_API_KEY: "re_test", HELIX_EMAIL_FROM: "h@example.com" });
    assert.equal(out[0].status, "skipped");
    assert.equal(gk.seen.filter((s) => s.method === "POST").length, 0);
  } finally {
    gk.server.close();
  }
});

test("a hold someone else claimed is skipped", async () => {
  const gk = await serve((s) => {
    if (s.url === "/executions/pending") return { status: 200, body: [pending("f1", "email.send", email)] };
    if (s.url.endsWith("/claim")) return { status: 409, body: "already claimed" };
    return { status: 500, body: "unexpected" };
  });
  process.env.SPARK_GATEKEEPER_URL = gk.url;
  try {
    const out = await runOnce({ RESEND_API_KEY: "re_test", HELIX_EMAIL_FROM: "h@example.com" });
    assert.equal(out[0].status, "skipped");
    assert.equal(gk.seen.some((s) => s.url.endsWith("/execution")), false);
  } finally {
    gk.server.close();
  }
});
