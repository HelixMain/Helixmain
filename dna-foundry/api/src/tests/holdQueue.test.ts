/**
 * holdQueue: the API → SparkGatekeeper POST /hold hand-off (HM-2).
 *
 * The loopback test starts the real gatekeeper binary. It looks for
 * SPARK_GATEKEEPER_BIN, then ../../spark-gatekeeper/target/debug/server
 * (run `cargo build` in spark-gatekeeper first). Without a binary it is
 * skipped and says so; it never pretends to pass.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { AddressInfo, createServer as netServer } from "node:net";
import { buildProposal, newActionId, submitHold } from "../services/holdQueue";

const baseInput = {
  companyId: "org_test",
  capability: "email.send",
  tool: "email.send",
  target: "email",
  operation: "send",
  risk: "medium" as const,
  arguments: { to: "owner@example.com", subject: "Hi", body: "Test" },
};

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = netServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

async function fakeGatekeeper(status: number, body: string): Promise<{ server: Server; url: string }> {
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

test("action ids match the contract pattern", () => {
  for (let i = 0; i < 50; i++) assert.match(newActionId(), /^act_[a-z0-9]{8,}$/);
});

test("buildProposal copies card fields only when present", () => {
  const bare = buildProposal(baseInput);
  assert.equal(bare.organization_id, "org_test");
  assert.equal("card_id" in bare, false);
  assert.equal("acting_hash" in bare, false);
  const grounded = buildProposal({ ...baseInput, card: { id: "dna_1234abcd", version: 4, acting_hash: "abc" } });
  assert.equal(grounded.card_id, "dna_1234abcd");
  assert.equal(grounded.card_version, 4);
  assert.equal(grounded.acting_hash, "abc");
});

test("submitHold throws when the gatekeeper is unreachable", async () => {
  const port = await freePort();
  process.env.SPARK_GATEKEEPER_URL = `http://127.0.0.1:${port}`;
  await assert.rejects(submitHold(buildProposal(baseInput)), /unreachable/);
});

test("submitHold throws on a non-202 answer", async () => {
  const { server, url } = await fakeGatekeeper(500, "boom");
  process.env.SPARK_GATEKEEPER_URL = url;
  try {
    await assert.rejects(submitHold(buildProposal(baseInput)), /HTTP 500/);
  } finally {
    server.close();
  }
});

test("submitHold throws when the answer has no hold_id (never invents one)", async () => {
  const { server, url } = await fakeGatekeeper(202, JSON.stringify({ status: "held" }));
  process.env.SPARK_GATEKEEPER_URL = url;
  try {
    await assert.rejects(submitHold(buildProposal(baseInput)), /no hold_id/);
  } finally {
    server.close();
  }
});

function gatekeeperBin(): string | null {
  const candidates = [
    process.env.SPARK_GATEKEEPER_BIN,
    path.resolve(__dirname, "../../../../spark-gatekeeper/target/debug/server"),
  ].filter((c): c is string => !!c);
  return candidates.find((c) => existsSync(c)) ?? null;
}

const bin = gatekeeperBin();

test(
  "loopback: API proposal reaches the real gatekeeper and shows in /held",
  { skip: bin ? false : "spark-gatekeeper binary not built (cargo build in spark-gatekeeper)" },
  async () => {
    const port = await freePort();
    const dir = mkdtempSync(path.join(tmpdir(), "hm2-"));
    let child: ChildProcess | null = null;
    try {
      child = spawn(bin as string, [], {
        env: {
          PATH: process.env.PATH ?? "",
          BIND_ADDR: `127.0.0.1:${port}`,
          DB_PATH: path.join(dir, "queue.db"),
        },
        stdio: "ignore",
      });
      const base = `http://127.0.0.1:${port}`;
      process.env.SPARK_GATEKEEPER_URL = base;
      // Wait for /health.
      const deadline = Date.now() + 15_000;
      for (;;) {
        try {
          const r = await fetch(`${base}/health`);
          if (r.ok) break;
        } catch { /* not up yet */ }
        if (Date.now() > deadline) throw new Error("gatekeeper did not start");
        await new Promise((r) => setTimeout(r, 100));
      }

      const proposal = buildProposal(baseInput);
      const { holdId, actionId } = await submitHold(proposal);
      assert.ok(holdId.length > 0);
      assert.equal(actionId, proposal.id);

      const held = (await (await fetch(`${base}/held?org=org_test`)).json()) as Array<Record<string, unknown>>;
      const item = held.find((h) => h.id === holdId);
      assert.ok(item, "hold must be listed in /held");
      assert.equal(item.action_id, proposal.id);
      const action = JSON.parse(item.action_json as string);
      assert.equal(action.tool, "email.send");
      assert.equal(action.arguments.to, "owner@example.com");
    } finally {
      child?.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
