/**
 * Boot the real API against a throwaway root, on an ephemeral port, and expose a
 * tiny client. Nothing about the server is stubbed: the same dist/index.js that
 * runs in production is spawned here with HELIX_* pointed at a temp dir.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

// helpers -> test -> api
export const API_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const ORIGIN_HOST = "127.0.0.1";

/**
 * Start the server; resolves once /health answers.
 *
 * `HELIX_TEST_ROOT` reuses an existing root, so a test can kill the process and
 * start a new one against the same durable state (that is how restart survival is
 * proven rather than asserted).
 */
export async function startApi(extraEnv = {}) {
  const { HELIX_TEST_ROOT, ...env } = extraEnv;
  const root = HELIX_TEST_ROOT ?? mkdtempSync(join(tmpdir(), "helix-isolation-"));
  const companies = join(root, "companies");
  mkdirSync(companies, { recursive: true });
  // Ephemeral port: pick a free one by binding then releasing.
  const port = await freePort();
  const origin = `http://${ORIGIN_HOST}:${port}`;

  // An operator key is a deliberate cross-company grant; tests need one to prove
  // the grant is the ONLY way across tenants.
  const operatorKey = "hk_op_" + randomBytes(16).toString("hex");
  writeFileSync(join(root, "operator-keys.json"), JSON.stringify({ keys: [operatorKey] }));

  const child = spawn(process.execPath, [join(API_DIR, "dist/index.js")], {
    env: {
      ...process.env,
      HELIX_PORT: String(port),
      HELIX_CARD_ROOT: companies,
      HELIX_COMPANIES: companies,
      HELIX_COMPANIES_DIR: companies,
      HELIX_ACCOUNTS_DIR: join(root, "accounts"),
      HELIX_ADMIN_FILE: join(root, "admin.json"),
      HELIX_AFFILIATE_PATH: join(root, "affiliates.json"),
      NEURAL_CACHE_DIR: join(root, "cache"),
      HELIX_SETTINGS_FILE: join(root, "settings.json"),
      HELIX_BUNDLE_KEY: join(root, "bundle-signing-key.pem"),
      HELIX_SESSION_SECRET_FILE: join(root, "session-secret"),
      HELIX_SECRETS_FILE: join(root, "secrets.json"),
      HELIX_OPERATOR_KEYS: join(root, "operator-keys.json"),
      HELIX_AUDIT_PATH: join(root, "audit.jsonl"),
      HELIX_SECRETS_ENC_FILE: join(root, "secrets.enc.json"),
      HELIX_SECRETS_KEY: "ab".repeat(32),
      HELIX_IDENTITY_KEY_DIR: join(root, "identity"),
      HELIX_IDENTITY_KEY_FILE: join(root, "identity-key.json"),
      HELIX_PENDING_DIR: join(root, "pending"),
      HELIX_ASSETS_PATH: join(root, "assets"),
      HELIX_LEADS_PATH: join(root, "leads"),
      HELIX_SCHEDULE_PATH: join(root, "schedule"),
      HELIX_SITES_PATH: join(root, "sites"),
      HELIX_SITE_ROOT: join(root, "sites"),
      HELIX_PUBLIC_SITE: join(root, "public"),
      HELIX_TURN_CREDS_PATH: join(root, "turn.json"),
      HELIX_PRD_PATH: join(root, "prd"),
      HELIX_API_BASE: origin,
      HELIX_RP_ID: ORIGIN_HOST,
      HELIX_RP_ORIGIN: origin,
      HELIX_INSECURE_COOKIES: "1",
      // No provider keys: every LLM route must fail closed, not borrow a real one.
      LLM_API_KEY: "",
      DEEPSEEK_API_KEY: "",
      OPENROUTER_API_KEY: "",
      NODE_ENV: "test",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d.toString()));
  child.stderr.on("data", (d) => (log += d.toString()));

  const deadline = Date.now() + 20_000;
  for (;;) {
    if (child.exitCode !== null) {
      throw new Error(`api exited (${child.exitCode}):\n${log.slice(-3000)}`);
    }
    try {
      const r = await fetch(`${origin}/health`);
      if (r.ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`api did not start:\n${log.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 150));
  }

  return {
    origin,
    root,
    operatorKey,
    companies,
    log: () => log,
    async stop() {
      child.kill("SIGKILL");
      await new Promise((r) => child.once("exit", r));
    },
    /** Per-company credentials written by signup. */
    keys(company) {
      return JSON.parse(readFileSync(join(companies, company, "api-keys.json"), "utf8"));
    },
    /** A minimal card, as onboarding's compiler would leave behind. */
    seedCard(company, { name }) {
      const card = {
        id: `dna_${company.replace(/-/g, "")}`,
        organizationId: company,
        format: "business-card/0.2",
        version: 1,
        identity: { name },
        operations: { channels: ["messaging"] },
        created_at: new Date().toISOString(),
      };
      mkdirSync(join(companies, company), { recursive: true });
      writeFileSync(join(companies, company, "card.json"), JSON.stringify(card, null, 2));
      return card;
    },
  };
}

async function freePort() {
  const net = await import("node:net");
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, ORIGIN_HOST, () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

/** Cookie-aware client (node fetch does not keep cookies). */
export function client(origin) {
  let cookie = "";
  return {
    get cookie() {
      return cookie;
    },
    setCookie(c) {
      cookie = c;
    },
    async req(method, path, { headers = {}, body, keepCookie = true } = {}) {
      const h = { ...headers };
      if (body !== undefined) h["content-type"] = "application/json";
      if (cookie) h.cookie = cookie;
      const res = await fetch(origin + path, {
        method,
        headers: h,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = res.headers.getSetCookie?.() ?? [];
      for (const c of set) {
        const pair = c.split(";")[0];
        if (keepCookie && pair && !pair.endsWith("=")) {
          const [name] = pair.split("=");
          const existing = cookie
            .split("; ")
            .filter((x) => x && !x.startsWith(name + "="));
          existing.push(pair);
          cookie = existing.join("; ");
        }
      }
      let json = null;
      const text = await res.text();
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = text;
      }
      return { status: res.status, json, headers: res.headers };
    },
  };
}
