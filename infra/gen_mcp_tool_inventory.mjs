#!/usr/bin/env node
/**
 * gen_mcp_tool_inventory.mjs — publish the MCP tool list from the servers, not from
 * memory.
 *
 * The checklist claimed "helix-mcp 27 + spark-gate-mcp 13". The servers say otherwise,
 * and the servers are the authority: this script starts each one over stdio, sends
 * `initialize` then `tools/list`, and writes what comes back. A number in a checklist
 * is a claim; a `tools/list` answer is evidence.
 *
 * The output is `docs/mcp-tool-inventory.md`, and `dna-foundry/mcp/toolInventory.test.js`
 * fails when the file and the servers disagree — so a server that gains or loses a tool
 * cannot leave the published list quietly wrong.
 *
 * EFFECT CLASSIFICATION IS DENY-BY-DEFAULT. A tool is "consequential" unless it says
 * otherwise (`annotations.readOnlyHint`) or someone wrote a reason in EFFECT below. An
 * unclassified new tool therefore publishes as consequential AND fails the test's
 * "every tool is classified" check: the safest answer is the one that cannot make a
 * write look like a read.
 *
 * Usage:
 *   node infra/gen_mcp_tool_inventory.mjs            # print the markdown
 *   node infra/gen_mcp_tool_inventory.mjs --write     # rewrite docs/mcp-tool-inventory.md
 *   node infra/gen_mcp_tool_inventory.mjs --check     # exit 1 if the file is stale
 */
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const DOC_PATH = resolve(ROOT, "docs/mcp-tool-inventory.md");

export const SERVERS = [
  {
    id: "helix",
    label: "helix-mcp",
    path: resolve(ROOT, "dna-foundry/mcp/helix-mcp.js"),
    role: "the platform surface (API tools + the seven dna.* foundry tools)",
  },
  {
    id: "spark",
    label: "spark-gate-mcp",
    path: resolve(ROOT, "dna-foundry/mcp/spark-gate-mcp.js"),
    role: "the SparkGatekeeper gate shim",
  },
];

/**
 * Why each tool is what it is. Read-only means the tool cannot change any state a
 * person would care about — no credits spent, no record written, no page published.
 * Anything not listed is consequential by default (see the header).
 */
export const EFFECT = {
  // API tools
  voice_call: ["consequential", "spends credits and sends a turn to the voice agent"],
  content_generate: ["consequential", "spends credits (PRD + asset generation)"],
  leads_discover: ["consequential", "spends credits per hunt"],
  site_publish: ["consequential", "builds and publishes the public landing page"],
  billing_status: [
    "consequential",
    "action=checkout creates a real Stripe session",
  ],
  analytics_query: ["read-only", "reads analytics for a period; the API charges nothing"],
  crm_manage: [
    "consequential",
    "create/update record proposals, and confirm/deny applies them",
  ],
  // foundry tools (handlers.py)
  dna_extract: ["consequential", "runs the swarm and writes a new card version"],
  dna_import_draft: ["consequential", "imports a Library draft and writes a company card version"],
  dna_get: ["read-only", "reads one card from disk"],
  dna_compile: ["consequential", "writes compiled artifacts into dna-foundry/compiled"],
  dna_diff: ["read-only", "computes a field-level diff between two cards"],
  dna_propose_change: ["consequential", "records a governed mutation (may mint a version)"],
  dna_decide_proposal: ["consequential", "approval mints a new card version"],
  dna_sense: ["consequential", "re-crawls and emits proposals"],
  directory_search: ["read-only", "opens card.json files and returns matches; no write path"],
  // the gate shim
  invoke: ["consequential", "forwards an action to the gate and the tool bus"],
};

/** Start one server, ask for its tools, close it. No network is involved: the API
 *  tools only reach out when CALLED, and the URL points at a discard port so a bug in
 *  startup cannot touch a real API. */
export function listTools(server, { timeoutMs = 10000, env = {} } = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [server.path], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        HELIX_API_URL: "http://127.0.0.1:9", // discard port: never a real API
        SPARK_CARD: "",
        ...env,
      },
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${server.label}: no tools/list answer within ${timeoutMs}ms`));
    }, timeoutMs);

    const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      out += chunk;
      let nl;
      while ((nl = out.indexOf("\n")) >= 0) {
        const line = out.slice(0, nl).trim();
        out = out.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 2) {
          clearTimeout(timer);
          child.stdin.end();
          if (msg.error) {
            reject(new Error(`${server.label}: tools/list failed: ${msg.error.message}`));
          } else {
            resolvePromise(msg.result.tools || []);
          }
        }
      }
    });
    child.stderr.on("data", (c) => {
      err += c;
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("exit", (code) => {
      if (code && code !== 0) {
        clearTimeout(timer);
        reject(new Error(`${server.label}: exited ${code}: ${err.slice(-400)}`));
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "gen_mcp_tool_inventory", version: "1" },
      },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  });
}

/** One line, no pipes, no newlines: a purpose a table can hold. */
export function purpose(description) {
  const text = String(description || "")
    .replace(/\s+/g, " ")
    .replace(/\|/g, "/")
    .trim();
  if (!text) return "(no description)";
  const first = text.match(/^.*?[.!?](?=\s|$)/);
  let line = (first ? first[0] : text).trim();
  if (line.length > 130) line = line.slice(0, 127).trimEnd() + "…";
  return line;
}

export function classify(name, tool) {
  const annotated = tool && tool.annotations && tool.annotations.readOnlyHint === true;
  const stated = EFFECT[name];
  if (annotated && stated && stated[0] !== "read-only") {
    // A contradiction is not a preference: refuse rather than publish either answer.
    throw new Error(
      `${name}: annotations.readOnlyHint is true but EFFECT says ${stated[0]} (${stated[1]})`
    );
  }
  if (annotated) return { effect: "read-only", why: "annotations.readOnlyHint" };
  if (stated) return { effect: stated[0], why: stated[1] };
  return {
    effect: "consequential",
    why: "unclassified; treated as consequential until someone states otherwise",
    unclassified: true,
  };
}

export function collect(servers = SERVERS, opts = {}) {
  return Promise.all(
    servers.map(async (server) => {
      const tools = await listTools(server, opts);
      return {
        ...server,
        tools: tools.map((t) => {
          const schema = t.inputSchema || {};
          const props = schema.properties || {};
          const required = Array.isArray(schema.required) ? schema.required : [];
          return {
            name: t.name,
            description: t.description || "",
            purpose: purpose(t.description),
            keys: Object.keys(props),
            required,
            effect: classify(t.name, t).effect,
            why: classify(t.name, t).why,
            unclassified: classify(t.name, t).unclassified === true,
            hasSchema: schema.type === "object",
          };
        }),
      };
    })
  );
}

const esc = (s) => String(s).replace(/\|/g, "\\|");

export function render(inventory) {
  const totals = inventory.reduce(
    (acc, s) => {
      acc.tools += s.tools.length;
      for (const t of s.tools) acc[t.effect === "read-only" ? "readOnly" : "consequential"] += 1;
      return acc;
    },
    { tools: 0, readOnly: 0, consequential: 0 }
  );

  const lines = [];
  lines.push("# MCP tool inventory");
  lines.push("");
  lines.push(
    "Generated by `infra/gen_mcp_tool_inventory.mjs` from the servers themselves: it starts"
  );
  lines.push(
    "each one over stdio and reads its `tools/list` answer. Not written from memory, and not"
  );
  lines.push(
    "edited by hand — `dna-foundry/mcp/toolInventory.test.js` fails when this page and the"
  );
  lines.push("servers disagree.");
  lines.push("");
  lines.push(
    "**Effect is deny-by-default.** A tool is listed as *consequential* unless the server"
  );
  lines.push(
    "marks it read-only (`annotations.readOnlyHint`) or it is named with a reason in the"
  );
  lines.push(
    "generator's `EFFECT` map. An unclassified new tool therefore publishes as consequential"
  );
  lines.push("and fails the test, rather than looking harmless by accident.");
  lines.push("");
  lines.push("## Counts");
  lines.push("");
  lines.push("| server | tools | read-only | consequential | what it is |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const s of inventory) {
    const ro = s.tools.filter((t) => t.effect === "read-only").length;
    lines.push(
      `| \`${s.label}\` | ${s.tools.length} | ${ro} | ${s.tools.length - ro} | ${esc(s.role)} |`
    );
  }
  lines.push(
    `| **total** | **${totals.tools}** | **${totals.readOnly}** | **${totals.consequential}** | |`
  );
  lines.push("");
  // MASTER-CHECKLIST claimed "helix-mcp 27 + spark-gate-mcp 13". Kept here so the
  // correction lives next to the numbers it corrects, and disappears if the claim
  // ever becomes true.
  const claimed = { helix: 27, spark: 13 };
  const drift = inventory
    .filter((s) => claimed[s.id] !== undefined && claimed[s.id] !== s.tools.length)
    .map((s) => `\`${s.label}\` claims ${claimed[s.id]}, serves ${s.tools.length}`);
  if (drift.length) {
    lines.push(
      `The checklist's counts are corrected here: ${drift.join("; ")}. These are the ` +
        "numbers the servers answer with, which is why the list is generated."
    );
  }

  for (const s of inventory) {
    lines.push("");
    lines.push(`## \`${s.label}\` (${s.tools.length} tools)`);
    lines.push("");
    lines.push("| tool | purpose | input keys | required | effect |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const t of s.tools) {
      const keys = t.keys.length ? t.keys.map((k) => `\`${k}\``).join(", ") : "—";
      const req = t.required.length ? t.required.map((k) => `\`${k}\``).join(", ") : "—";
      const effect = t.effect === "read-only" ? "read-only" : "**consequential**";
      lines.push(`| \`${t.name}\` | ${esc(t.purpose)} | ${keys} | ${req} | ${effect} |`);
    }
  }
  lines.push("");
  lines.push("## Why each consequential tool is consequential");
  lines.push("");
  lines.push("| tool | reason |");
  lines.push("| --- | --- |");
  for (const s of inventory) {
    for (const t of s.tools) {
      if (t.effect !== "read-only") lines.push(`| \`${t.name}\` | ${esc(t.why)} |`);
    }
  }
  lines.push("");
  return lines.join("\n");
}

export async function realDoc() {
  return render(await collect());
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  realDoc()
    .then((md) => {
      if (args.includes("--write")) {
        writeFileSync(DOC_PATH, md);
        process.stdout.write(`wrote ${DOC_PATH}\n`);
      } else if (args.includes("--check")) {
        let onDisk = "";
        try {
          onDisk = readFileSync(DOC_PATH, "utf8");
        } catch {
          process.stdout.write("missing docs/mcp-tool-inventory.md — run --write\n");
          process.exit(1);
        }
        if (onDisk.trim() !== md.trim()) {
          process.stdout.write(
            "docs/mcp-tool-inventory.md is stale — run node infra/gen_mcp_tool_inventory.mjs --write\n"
          );
          process.exit(1);
        }
        process.stdout.write("docs/mcp-tool-inventory.md matches the servers\n");
      } else {
        process.stdout.write(md);
      }
    })
    .catch((e) => {
      process.stderr.write(`gen_mcp_tool_inventory: ${e.message}\n`);
      process.exit(1);
    });
}
