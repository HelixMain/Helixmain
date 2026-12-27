#!/usr/bin/env node
/**
 * helix-mcp — the OMO platform MCP surface.
 *
 * Every capability the platform owns is exposed as an MCP tool so any agent
 * (Claude Code, opencode, the onboarding agent, the dashboard) can drive the
 * platform over ONE contract instead of screen-scraping the dashboard. This is
 * the agent-native half the audit found missing: the DNA foundry declared 7
 * `dna.*` tools but nothing served them, and voice/content/leads/site were not
 * invocable at all.
 *
 * Each tool is a THIN client of the local API (dna-foundry/api, 127.0.0.1:3101).
 * The API owns the work — extraction, metering, approval handoff, generation.
 * This server owns only the agent-facing shape. It decides nothing, duplicates
 * no logic, and returns the API's answer verbatim (status + body). Nothing here
 * fabricates a result: if the API is down, the tool reports it as an error.
 *
 * Tools:
 *   voice_call        one turn of a company's card-grounded voice agent
 *   content_generate  campaign PRD -> channel assets for a company
 *   leads_discover    hunt leads (Apollo text filters, or OSM/Overpass by GPS)
 *   site_publish      generate the company's landing site from its card
 *   billing_status    credits/plan/usage + tier&pack prices; action=checkout creates
 *                     a real Stripe session (the only write; still mints no credits)
 *   analytics_query   a company's analytics for a period (READ-ONLY — no charge)
 *   crm_manage        list/summary/by_stage/proposals (reads) plus propose->confirm
 *                     for contacts — create/update only RECORD a proposal, nothing
 *                     is written until an owner confirms
 *
 *   dna_extract         run the extractor swarm against a URL -> a DNA card
 *   dna_get             fetch a card by id
 *   dna_import_draft    import a Library CARD.md draft into a canonical card
 *   dna_compile         compile a card into prompt/policy/allowlist/rag
 *   dna_diff            field-level diff between two card versions
 *   dna_propose_change  propose a governed card mutation
 *   dna_decide_proposal approve/deny a pending proposal
 *   dna_sense           tiered re-crawl (change detection -> targeted extraction)
 *
 * TWO WORLDS, TWO TRUST LEVELS — do not conflate them:
 *   The API tools (voice/content/leads/site/billing/analytics/crm) are thin clients
 *   of the platform API and carry a per-company key; they resolve
 *   /etc/helix/companies/<slug>. The dna.* tools run the FOUNDRY's own swarm and
 *   compiler locally (handlers.py) against dna-foundry/cards + api/data/cards, and
 *   carry no tenant key. A foundry card is not a platform company.
 *
 * Cost note: only voice_call, content_generate, leads_discover and site_publish
 * spend credits, because only their API routes call deductCredits. The read tools
 * above wrap routes that do not charge, so they charge nothing — that is the
 * API's behaviour passed through, not a decision made here. dna.* never reach the
 * API, so they cost nothing either. Credits enter ONLY through Stripe's webhook
 * after a real payment; no tool here can mint them, and the API's top-up route is
 * deliberately not exposed.
 *
 * Write note: the only tools that change platform state are site_publish (a real
 * build), billing_status action=checkout (a Stripe session), and crm_manage's
 * propose->confirm pair. crm_manage create/update are PROPOSALS — they record an
 * intent and return 202; an owner credential applies it via confirm/deny.
 *
 * Env:
 *   HELIX_API_URL   default http://127.0.0.1:3101
 *   HELIX_API_KEY   optional override credential. When unset, the server reads
 *                   the target company's own company-level key from
 *                   <HELIX_CARD_ROOT>/<companyId>/api-keys.json — the presented
 *                   key IS the tenant identity, so we never hard-code one.
 *   HELIX_OWNER_KEY optional override for owner-gated routes (crm_manage confirm/
 *                   deny). When unset, the owner key is read from the same file.
 *
 * Transport: stdio MCP, newline-delimited JSON-RPC 2.0.
 */

"use strict";

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const execHistory = require("./execution-history");

const API_URL = (process.env.HELIX_API_URL || "http://127.0.0.1:3101").replace(/\/+$/, "");
const KEY_ROOT = process.env.HELIX_CARD_ROOT || "/etc/helix/companies";
const ENV_KEY = process.env.HELIX_API_KEY || "";
const ENV_OWNER_KEY = process.env.HELIX_OWNER_KEY || "";
const SERVER_NAME = "helix-mcp";
const SERVER_VERSION = "0.1.0";
const PROTOCOL_VERSION = "2024-11-05";

/** Read the target company's own key file. Values are NEVER hard-coded here. */
function keyRec(companyId) {
  if (!companyId) return null;
  try {
    return JSON.parse(
      fs.readFileSync(path.join(KEY_ROOT, String(companyId), "api-keys.json"), "utf8"));
  } catch {
    return null; // no key on disk — the API will answer 401, which is honest
  }
}

/** Resolve the credential to present for a call against `companyId`.
 *
 *  All business routes are authenticated (hardening #1). The company-level key
 *  lives in the same 0600 store the API issues from, so a machine caller reads
 *  the tenant's own key rather than carrying a copy. HELIX_API_KEY overrides. */
function keyFor(companyId) {
  if (ENV_KEY) return ENV_KEY;
  const rec = keyRec(companyId);
  return rec && typeof rec.company === "string" && rec.company ? rec.company : null;
}

/** The owner key for `companyId` — for owner-gated routes (proposal confirm/deny).
 *  requireOwner reads `x-owner-key`; the company key cannot stand in for it. */
function ownerKeyFor(companyId) {
  if (ENV_OWNER_KEY) return ENV_OWNER_KEY;
  const rec = keyRec(companyId);
  return rec && typeof rec.owner === "string" && rec.owner ? rec.owner : null;
}

const ROLES = ["front-desk", "sales", "content", "owner-manager"];

const TOOLS = [
  {
    name: "voice_call",
    description:
      "Run one turn of a company's card-grounded voice agent: send what the caller " +
      "said, get the agent's reply. The agent is compiled from the company's DNA card " +
      "(identity, voice, policies) — it answers only from that card. This is the same " +
      "turn the AI front desk runs; it does not place a PSTN call.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: { type: "string", description: "Company/card slug, e.g. demo-barber" },
        message: { type: "string", description: "What the caller said" },
        role: {
          type: "string",
          enum: ROLES,
          description: "Which agent role answers (default front-desk)",
        },
        cardId: { type: "string", description: "Card id, if it differs from companyId" },
      },
      required: ["companyId", "message"],
    },
  },
  {
    name: "content_generate",
    description:
      "Generate a marketing campaign for a company, grounded in its card. Supply " +
      "either a ready `prd`, or a `goal` plus non-empty `channels[]` (the tool builds " +
      "the PRD first). Returns the generated per-channel assets. This costs credits " +
      "(PRD + asset generation).",
    inputSchema: {
      type: "object",
      properties: {
        companyId: { type: "string", description: "Company slug (metering + card lookup)" },
        cardId: { type: "string", description: "Card id, if it differs from companyId" },
        goal: { type: "string", description: "Campaign goal, e.g. 'fill weekday lunch slots'" },
        channels: {
          type: "array",
          items: { type: "string" },
          description: "Channels to generate for, e.g. ['instagram','email']",
        },
        prd: { type: "object", description: "A ready PRD — skips PRD generation when supplied" },
      },
      required: ["companyId"],
    },
  },
  {
    name: "leads_discover",
    description:
      "Hunt leads for a company. With lat/lng, uses the OSM/Overpass path (real " +
      "nearby businesses); with text filters (industry/location/keywords), uses the " +
      "Apollo path. Returns the discovered leads. Costs credits per hunt.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: { type: "string", description: "Company slug (metering + card lookup)" },
        cardId: { type: "string", description: "Card id, if it differs from companyId" },
        industry: { type: "string", description: "Target industry, e.g. 'barbershop'" },
        location: { type: "string", description: "Target location text, e.g. 'Parlin, NJ'" },
        size: { type: "string", description: "Company size band, if the backend supports it" },
        keywords: { type: "array", items: { type: "string" }, description: "Extra keywords" },
        lat: { type: "number", description: "Latitude — switches to the OSM path" },
        lng: { type: "number", description: "Longitude — switches to the OSM path" },
        radiusMeters: { type: "number", description: "OSM search radius in meters" },
      },
      required: ["companyId"],
    },
  },
  {
    name: "site_publish",
    description:
      "Publish the company's landing page to the public site and return its real " +
      "URL (https://helixmain.duckdns.org/b/{companyId}/). The page is built " +
      "deterministically from the card — the card stays the source of truth — and " +
      "deployed to the web root. Credits are charged only after a successful " +
      "publish, so a failed build costs nothing.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: { type: "string", description: "Company slug whose card drives the site" },
      },
      required: ["companyId"],
    },
  },
  {
    name: "billing_status",
    description:
      "A company's billing surface. `action=status` (default) is READ-ONLY: credit " +
      "balance + tier, latest plan, usage history — it spends no credits. " +
      "`action=config` lists tier/pack prices. `action=checkout` CREATES a real Stripe " +
      "Checkout session for a `priceId` and returns the API's checkoutUrl verbatim " +
      "(the one write here); `action=portal` opens the customer portal. No action can " +
      "mint credits — credits are added ONLY by Stripe's webhook after a real payment, " +
      "so the API's top-up route is deliberately not exposed.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: { type: "string", description: "Company slug" },
        action: {
          type: "string",
          enum: ["status", "config", "checkout", "portal"],
          description: "status (default) | config | checkout | portal",
        },
        priceId: {
          type: "string",
          description: "Stripe price id — required for action=checkout (see action=config)",
        },
        from: { type: "string", description: "Optional ISO date — usage history lower bound" },
        to: { type: "string", description: "Optional ISO date — usage history upper bound" },
      },
      required: ["companyId"],
    },
  },
  {
    name: "analytics_query",
    description:
      "Read a company's analytics for a period. READ-ONLY — spends no credits. With " +
      "`enriched`, adds campaign/lead roll-ups; note the API computes the enriched " +
      "lead totals system-wide (all companies), so treat those two numbers as platform " +
      "totals, not this company's.",
    inputSchema: {
      type: "object",
      properties: {
        companyId: { type: "string", description: "Company slug" },
        period: {
          type: "string",
          enum: ["day", "week", "month"],
          description: "Reporting period (default week)",
        },
        enriched: { type: "boolean", description: "Include the enriched roll-up" },
      },
      required: ["companyId"],
    },
  },
  {
    name: "crm_manage",
    description:
      "Work a company's CRM. Reads (list/summary/by_stage) and `proposals` are free. " +
      "`create`/`update` do NOT write — they RECORD a pending proposal (202) and change " +
      "nothing; `confirm`/`deny` APPLY or discard a proposal and require the owner " +
      "credential. This is propose → confirm, the same two-step as card edits: an agent " +
      "drafts, an owner applies. (The CRM store is in-memory, so a proposal can outlive " +
      "the contact it targets — confirming a vanished contact is an honest 404.)",
    inputSchema: {
      type: "object",
      properties: {
        companyId: { type: "string", description: "Company slug" },
        action: {
          type: "string",
          enum: ["list", "summary", "by_stage", "create", "update", "proposals", "confirm", "deny"],
          description: "What to do (default list)",
        },
        stage: { type: "string", description: "Pipeline stage — for action=by_stage" },
        contactId: { type: "string", description: "Contact id — for action=update" },
        contact: { type: "object", description: "Contact fields — for action=create" },
        note: { type: "string", description: "Append a note — for action=update" },
        updates: { type: "object", description: "Field updates — for action=update" },
        cardId: { type: "string", description: "Card to validate a stage move — for action=update" },
        proposalId: { type: "string", description: "Proposal id (crp_…) — for action=confirm|deny" },
        summary: { type: "string", description: "Human summary recorded on the proposal" },
      },
      required: ["companyId"],
    },
  },

  // ── the DNA foundry tools. Names + schemas mirror dna-foundry/mcp/tools.json
  //    exactly; the implementation is the existing handlers.py (see dnaRun). ──────
  {
    name: "dna_extract",
    description:
      "Run the extractor swarm against a business URL (or file:// fixture) and emit a " +
      "validated, versioned DNA card. Drives the foundry's own swarm.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "Business website URL, or file:// path for fixtures" },
        organization_id: { type: "string", description: "Organization contract id, e.g. org_demo0001" },
      },
      required: ["url"],
    },
  },
  {
    name: "dna_get",
    description: "Fetch a DNA card by id from the foundry card tree.",
    inputSchema: {
      type: "object",
      properties: { card_id: { type: "string", description: "Card id, e.g. dna_80a09ce4" } },
      required: ["card_id"],
    },
  },
  {
    name: "dna_import_draft",
    description: "Import a Library steward CARD.md draft conservatively into a company's canonical card.json and compiled business-card/0.1. The source draft is retained with its SHA-256; only explicit identity fields are mapped and remaining fields stay unknown.",
    inputSchema: {
      type: "object",
      properties: {
        source_path: { type: "string", description: "CARD.md path under the Clients Library" },
        company_id: { type: "string", description: "Safe company portfolio slug" },
        canonical_payload: { type: "object", description: "Optional normalized payload with a complete matching field_provenance map" },
        field_provenance: { type: "object", description: "Required with canonical_payload; per-leaf status, value, source_ref, UTC capture time, and confidence" },
      },
      required: ["source_path", "company_id"],
    },
  },
  {
    name: "dna_compile",
    description:
      "Deterministically compile a DNA card into system prompt, policy seed, tool " +
      "allowlist, and RAG manifest.",
    inputSchema: {
      type: "object",
      properties: { card_id: { type: "string", description: "Card id to compile" } },
      required: ["card_id"],
    },
  },
  {
    name: "dna_diff",
    description: "Field-level diff between two card versions.",
    inputSchema: {
      type: "object",
      properties: {
        card_a: { type: "string", description: "Older card id" },
        card_b: { type: "string", description: "Newer card id" },
      },
      required: ["card_a", "card_b"],
    },
  },
  {
    name: "dna_propose_change",
    description:
      "Propose a governed mutation to a DNA card (field, old, new, evidence, confidence). " +
      "Low-risk factual updates mint a new version with hash chain + changelog + receipt; " +
      "identity/voice/policy/competitor changes await approval.",
    inputSchema: {
      type: "object",
      properties: {
        card_id: { type: "string", description: "Card id, e.g. dna_80a09ce4" },
        field: { type: "string", description: "Dotted field path, e.g. operations.hours" },
        old: { description: "Current value the proposer saw" },
        new: { description: "Proposed new value" },
        evidence: { type: "string", description: "Source for the change, e.g. google_listing" },
        confidence: { type: "number", description: "0-1, default 0.7" },
      },
      required: ["card_id", "field", "old", "new"],
    },
  },
  {
    name: "dna_decide_proposal",
    description: "Approve or deny a pending proposal. Approval mints the new card version.",
    inputSchema: {
      type: "object",
      properties: {
        proposal_id: { type: "string" },
        decision: { type: "string", enum: ["approve", "deny"] },
        decided_by: { type: "string", description: "default: operator" },
      },
      required: ["proposal_id", "decision"],
    },
  },
  {
    name: "dna_sense",
    description:
      "Tiered, cost-efficient re-crawl: Tier-0 change detection, Tier-1 heuristic triage, " +
      "Tier-2 targeted extraction emitting dna_propose_change proposals, Tier-3 full " +
      "re-extract on redesign. Adaptive per-site cadence from the volatility sidecar.",
    inputSchema: {
      type: "object",
      properties: {
        organization_id: { type: "string" },
        force: { type: "boolean", description: "ignore adaptive cadence" },
      },
      required: ["organization_id"],
    },
  },
  {
    name: "history_list",
    description:
      "Read the tool-call ledger (READ-ONLY): one row per MCP call with tool, outcome " +
      "(allowed/refused/failed), a stable reason code, tenant/session identifiers, " +
      "timestamp and receipt reference. Arguments are hashed, never stored, so no " +
      "customer data or Card content appears here. The chain is verified on read; " +
      "chain_ok=false means the file was edited or truncated after the fact.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "1-200, default 50" },
        tool: { type: "string", description: "exact tool name filter" },
        outcome: {
          type: "string",
          enum: ["allowed", "refused", "failed"],
          description: "exact outcome filter",
        },
        before_seq: {
          type: "integer",
          description: "exclusive cursor: return rows older than this seq",
        },
      },
      required: [],
    },
  },
  // ── hierarchy tools ─────────────────────────────────────────────────────────
  // NOTE: there is deliberately no `agent_delegate` here. The Account Agent
  // delegates with ZeroClaw's NATIVE `delegate` tool instead: that runs the
  // sub-agent in-process, whereas an MCP tool that opens a fresh WS session
  // back into the daemon cannot get a turn while the caller's own turn is in
  // flight, so it hung to its timeout every single time.
  {
    name: "directory_search",
    description:
      "Search every business card in the directory (READ-ONLY). Returns matching " +
      "businesses with the public page a visitor should be sent to. Use this for " +
      "'find me a barbershop near me' style discovery. This tool cannot write anything.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Free text: a trade, a place, or an offering. Empty lists all.",
        },
      },
      required: ["query"],
    },
  },
];

/** POST a JSON body to the API and normalise the answer. Never throws on a
 *  non-2xx — a 402 (out of credits) or 404 (no card) is a legitimate answer,
 *  not a transport failure. Only an unreachable API is an error. */
async function api(pathname, body, opts) {
  const { method = "POST", companyId = null, owner = false } = opts || {};
  const url = API_URL + pathname;
  const headers = { "content-type": "application/json" };
  // The tenant key comes from the path/args for reads (which carry no body) and
  // from the body for writes. Either way it is the target company's OWN key.
  const tenant = companyId || (body && body.companyId);
  const key = keyFor(tenant);
  if (key) headers["x-api-key"] = key;
  // Owner-gated routes (proposal confirm/deny) need BOTH: requireAuth reads
  // x-api-key, requireOwner reads x-owner-key. Both come from the same tenant's
  // own key file — this tool never holds a shared or elevated credential.
  if (owner) {
    const ok = ownerKeyFor(tenant);
    if (ok) headers["x-owner-key"] = ok;
  }
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: method === "GET" ? undefined : JSON.stringify(body ?? {}),
    });
  } catch (e) {
    return { httpStatus: 0, body: { ok: false, error: `API unreachable at ${url}: ${e.message}` } };
  }
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = { raw: text.slice(0, 4000) };
  }
  return { httpStatus: res.status, body: parsed };
}

/**
 * The seven `dna.*` tools predate the platform API. Their implementation already
 * exists as `dna-foundry/mcp/handlers.py` — a dispatcher that drives the foundry's
 * own swarm + compiler. Nothing served it, so those tools "existed but went
 * nowhere". We SERVE that implementation rather than re-implement it against the
 * API: there is no API route for dna_sense, and fabricating one would be exactly
 * the fiction this is meant to remove.
 *
 * What this preserves, and you should know it:
 *   - dna.* operate on the FOUNDRY tree (dna-foundry/cards, api/data/cards) and run
 *     locally as the host user. The other tools are thin clients of the platform
 *     API and carry a tenant key, resolving /etc/helix/companies/<slug>.
 *   - So they are two different card WORLDS and two different trust levels. See README.
 *
 * Results are marked `local` so the caller sees no invented HTTP status.
 */
function dnaRun(tool, args) {
  const python = process.env.HELIX_PYTHON || "python3";
  const script = path.join(__dirname, "handlers.py");
  if (!fs.existsSync(script)) {
    return { local: true, body: { ok: false, error: `handlers.py not found at ${script}` } };
  }
  const r = spawnSync(python, [script, tool, JSON.stringify(args)], {
    encoding: "utf8",
    timeout: Number(process.env.HELIX_DNA_TIMEOUT_MS || 120000),
    maxBuffer: 8 * 1024 * 1024,
    cwd: __dirname,
  });
  const out = (r.stdout || "").trim();
  if (!out) {
    const why = r.error ? r.error.message : `exit ${r.status}`;
    const tail = r.stderr ? String(r.stderr).slice(-500) : "";
    return { local: true, body: { ok: false, error: `dna handler produced no output (${why})${tail ? `: ${tail}` : ""}` } };
  }
  try {
    return { local: true, body: JSON.parse(out) };
  } catch {
    return { local: true, body: { ok: true, output: out.slice(-4000) } };
  }
}

// ── hierarchy: read-only directory search ────────────────────────────────────
// Delegation is NOT here. The Account Agent uses ZeroClaw's native `delegate`
// tool, which runs the sub-agent in-process; an MCP tool that dials a fresh WS
// session back into the daemon never gets a turn while the caller's own turn is
// in flight, so it hung to its timeout on every call.

const COMPANIES_DIR = process.env.HELIX_COMPANIES_DIR || "/etc/helix/companies";

/** Search every company card. READ-ONLY by construction — it opens card.json
 *  files and returns matches; it has no write path at all. */
function directorySearch(query) {
  const fs = require("fs");
  const path = require("path");
  const q = String(query || "").toLowerCase().trim();
  let dirs = [];
  try {
    dirs = fs
      .readdirSync(COMPANIES_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return { local: true, body: { ok: true, count: 0, matches: [] } };
  }

  const matches = [];
  for (const id of dirs) {
    let card;
    try {
      card = JSON.parse(fs.readFileSync(path.join(COMPANIES_DIR, id, "card.json"), "utf8"));
    } catch {
      continue;
    }
    const ident = card.identity || {};
    const offerings = (card.offerings || []).map((o) => o.name || "").join(" ");
    const hay = [ident.name, ident.type, ident.location, ident.elevator_pitch, offerings]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    if (q && !hay.includes(q)) continue;
    matches.push({
      company: id,
      name: ident.name || id,
      type: ident.type || null,
      location: ident.location || null,
      phone: ident.phone || null,
      offerings: (card.offerings || []).map((o) => o.name),
      page: `/b/${id}/`,
    });
  }
  return { local: true, body: { ok: true, count: matches.length, matches: matches.slice(0, 8) } };
}

const HANDLERS = {
  "voice_call": (a) =>
    api("/agent/session", {
      companyId: a.companyId,
      cardId: a.cardId,
      role: a.role,
      message: a.message,
    }),

  "content_generate": async (a) => {
    let prd = a.prd;
    if (!prd) {
      if (!a.goal || !Array.isArray(a.channels) || a.channels.length === 0) {
        return {
          httpStatus: 0,
          body: {
            ok: false,
            error: "content_generate needs either `prd`, or `goal` + a non-empty `channels[]`",
          },
        };
      }
      const p = await api("/content/prd", {
        companyId: a.companyId,
        cardId: a.cardId ?? a.companyId,
        goal: a.goal,
        channels: a.channels,
      });
      if (p.httpStatus !== 200 || !p.body || !p.body.prd) return p;
      prd = p.body.prd;
    }
    const g = await api("/content/generate", {
      companyId: a.companyId,
      cardId: a.cardId ?? a.companyId,
      prd,
    });
    // Surface the PRD alongside the assets so the caller sees what was targeted.
    if (g.body && typeof g.body === "object" && !Array.isArray(g.body)) {
      g.body = { ...g.body, prd };
    }
    return g;
  },

  "leads_discover": (a) => {
    if (typeof a.lat === "number" && typeof a.lng === "number") {
      return api("/sales/hunt/gps", {
        companyId: a.companyId,
        lat: a.lat,
        lng: a.lng,
        industry: a.industry,
        radiusMeters: a.radiusMeters,
      });
    }
    return api("/sales/hunt", {
      companyId: a.companyId,
      cardId: a.cardId ?? a.companyId,
      filters: {
        industry: a.industry,
        location: a.location,
        size: a.size,
        keywords: a.keywords,
      },
    });
  },

  "site_publish": async (a) => {
    // The API now publishes via the Hugo pipeline and returns the real public
    // URL in `url`; we surface it verbatim rather than inventing a path.
    return api("/site/generate", { companyId: a.companyId });
  },

  // Compose the billing picture from the API's own endpoints. Each part is the
  // API's answer; nothing is derived here. None of these routes charge credits.
  "billing_status": async (a) => {
    const q = encodeURIComponent(a.companyId);
    const action = a.action || "status";

    if (action === "config") {
      // Tier + pack prices, straight from the API.
      return api("/billing/config", null, { method: "GET", companyId: a.companyId });
    }
    if (action === "portal") {
      return api(`/billing/portal/${q}`, null, { method: "GET", companyId: a.companyId });
    }
    if (action === "checkout") {
      if (!a.priceId) {
        return {
          httpStatus: 0,
          body: { ok: false, error: "action=checkout needs `priceId` (see action=config)" },
        };
      }
      // The one write in this tool: create a Stripe Checkout session. It adds NO
      // credits — only Stripe's webhook does that, after a real payment. We never
      // call the API's top-up route; that would be a money printer.
      return api(
        "/billing/checkout",
        { companyId: a.companyId, priceId: a.priceId },
        { companyId: a.companyId }
      );
    }
    if (action !== "status") {
      return { httpStatus: 0, body: { ok: false, error: `unknown action: ${action}` } };
    }

    const credits = await api(`/metering/${q}`, null, { method: "GET", companyId: a.companyId });
    if (credits.httpStatus !== 200) return credits; // 401/404 is the honest answer
    const plan = await api(`/plan/${q}`, null, { method: "GET", companyId: a.companyId });
    const qs = [];
    if (a.from) qs.push(`from=${encodeURIComponent(a.from)}`);
    if (a.to) qs.push(`to=${encodeURIComponent(a.to)}`);
    const history = await api(
      `/metering/${q}/history${qs.length ? `?${qs.join("&")}` : ""}`,
      null,
      { method: "GET", companyId: a.companyId }
    );
    const entries =
      history.httpStatus === 200 && history.body && Array.isArray(history.body.entries)
        ? history.body.entries
        : history.httpStatus === 200
          ? history.body
          : null;
    return {
      httpStatus: 200,
      body: {
        ok: true,
        companyId: a.companyId,
        credits: credits.body,
        // A 404 on the plan means "none generated yet" — a real answer, not an error.
        plan: plan.httpStatus === 200 ? plan.body : null,
        plan_http_status: plan.httpStatus,
        history: entries,
      },
    };
  },

  "analytics_query": (a) => {
    const period = a.period || "week";
    if (!["day", "week", "month"].includes(period)) {
      return { httpStatus: 0, body: { ok: false, error: "period must be day|week|month" } };
    }
    const q = encodeURIComponent(a.companyId);
    const path = a.enriched
      ? `/analytics/${q}/enriched?period=${period}`
      : `/analytics/${q}?period=${period}`;
    return api(path, null, { method: "GET", companyId: a.companyId });
  },

  "crm_manage": (a) => {
    const q = encodeURIComponent(a.companyId);
    switch (a.action || "list") {
      case "list":
        return api(`/crm/contacts/${q}`, null, { method: "GET", companyId: a.companyId });
      case "summary":
        return api(`/crm/summary/${q}`, null, { method: "GET", companyId: a.companyId });
      case "by_stage":
        if (!a.stage) {
          return { httpStatus: 0, body: { ok: false, error: "action=by_stage needs `stage`" } };
        }
        return api(`/crm/contacts/${q}/stage/${encodeURIComponent(a.stage)}`, null, {
          method: "GET",
          companyId: a.companyId,
        });
      case "proposals":
        return api(`/crm/proposals/${q}`, null, { method: "GET", companyId: a.companyId });
      case "create":
        if (!a.contact || typeof a.contact !== "object") {
          return { httpStatus: 0, body: { ok: false, error: "action=create needs `contact`" } };
        }
        // PROPOSE: records a pending proposal (202). No contact exists yet —
        // action=confirm applies it.
        return api(
          "/crm/contacts",
          { companyId: a.companyId, contact: a.contact, summary: a.summary },
          { companyId: a.companyId }
        );
      case "update": {
        if (!a.contactId) {
          return { httpStatus: 0, body: { ok: false, error: "action=update needs `contactId`" } };
        }
        if (!a.stage && !a.note && !a.updates) {
          return { httpStatus: 0, body: { ok: false, error: "action=update needs one of stage/note/updates" } };
        }
        const body = { companyId: a.companyId };
        if (a.stage) body.stage = a.stage;
        if (a.note) body.note = a.note;
        if (a.updates) body.updates = a.updates;
        if (a.cardId) body.cardId = a.cardId;
        if (a.summary) body.summary = a.summary;
        // PROPOSE: records a pending proposal (202), mutating nothing. companyId
        // rides along so the API records it under the right tenant.
        // NB: this route is PATCH — the default verb here is POST, which 404s.
        return api(`/crm/contacts/${encodeURIComponent(a.contactId)}`, body, {
          method: "PATCH",
          companyId: a.companyId,
        });
      }
      case "confirm": {
        if (!a.proposalId) {
          return { httpStatus: 0, body: { ok: false, error: "action=confirm needs `proposalId`" } };
        }
        // APPLY: owner credential required — propose is company-level, apply is not.
        return api(
          `/crm/proposals/${encodeURIComponent(a.proposalId)}/confirm`,
          {},
          { method: "POST", companyId: a.companyId, owner: true }
        );
      }
      case "deny": {
        if (!a.proposalId) {
          return { httpStatus: 0, body: { ok: false, error: "action=deny needs `proposalId`" } };
        }
        return api(
          `/crm/proposals/${encodeURIComponent(a.proposalId)}/deny`,
          {},
          { method: "POST", companyId: a.companyId, owner: true }
        );
      }
      default:
        return { httpStatus: 0, body: { ok: false, error: `unknown action: ${a.action}` } };
    }
  },

  // ── DNA foundry tools: dispatch to the existing handlers.py (see dnaRun) ───
  "dna_extract": (a) => dnaRun("dna_extract", { url: a.url, organization_id: a.organization_id }),
  "dna_get": (a) => dnaRun("dna_get", { card_id: a.card_id }),
  "dna_import_draft": (a) => dnaRun("dna_import_draft", {
    source_path: a.source_path, company_id: a.company_id,
    ...(a.canonical_payload ? { canonical_payload: a.canonical_payload } : {}),
    ...(a.field_provenance ? { field_provenance: a.field_provenance } : {}),
  }),
  "dna_compile": (a) => dnaRun("dna_compile", { card_id: a.card_id }),
  "dna_diff": (a) => dnaRun("dna_diff", { card_a: a.card_a, card_b: a.card_b }),
  "dna_propose_change": (a) =>
    dnaRun("dna_propose_change", {
      card_id: a.card_id,
      field: a.field,
      old: a.old,
      new: a.new,
      evidence: a.evidence,
      confidence: a.confidence,
    }),
  "dna_decide_proposal": (a) =>
    dnaRun("dna_decide_proposal", {
      proposal_id: a.proposal_id,
      decision: a.decision,
      decided_by: a.decided_by,
    }),
  "dna_sense": (a) =>
    dnaRun("dna_sense", { organization_id: a.organization_id, force: a.force }),

  // ── the ledger, read back through the same surface that writes it ──────────
  "history_list": (a) => {
    const page = execHistory.list({
      limit: a.limit,
      tool: a.tool,
      outcome: a.outcome,
      beforeSeq: a.before_seq,
    });
    // `file` is an operator path, not part of the agent-facing result.
    const { file, ...body } = page;
    return { local: true, httpStatus: 200, body };
  },

  // ── hierarchy tools ─────────────────────────────────────────────────────────
  "directory_search": (a) => directorySearch(a.query),
};

function rpcResult(id, result) {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}
function rpcError(id, code, message) {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

// OPTIONAL READ-ONLY INSTANCE. Setting HELIX_MCP_ALLOW to a comma-separated tool
// list publishes ONLY those tools: they are the only ones advertised, and a call
// to anything else is refused. Enforcement is at the GRANT — an unlisted tool is
// never visible to the model, so it cannot be talked into calling it. The
// Directory Agent runs this way.
const ALLOW = (process.env.HELIX_MCP_ALLOW || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const VISIBLE_TOOLS = ALLOW.length ? TOOLS.filter((t) => ALLOW.includes(t.name)) : TOOLS;

// ── rate limiting at dispatch (MASTER §13) ────────────────────────────────────
// Every tools/call is charged against config BEFORE its handler runs, so a
// refused call spends nothing downstream (no API call, no provider call).
// Config is the same JSON shape as the API/gatekeeper doors
// (docs/rate-limits.md), pointed to by HELIX_MCP_RATE_LIMITS:
//   { "version": 1, "defaults": {...}, "doors": { "tools-call": {...} }, "max_keys": N }
// Missing env/file = the stated defaults below (shipping defaults, NOT
// decided policy); a present-but-invalid file refuses to start, naming the
// file and field. Keying is per tenant (companyId/organization_id argument,
// else a shared "no-tenant" bucket) — in-process, per-instance, bounded by
// max_keys with fixed-window expiry. This instance is stdio: the caller is
// the agent process itself, so this is flood friction, not authentication.
const RATE_DEFAULTS = {
  version: 1,
  defaults: { max_requests: 600, window_seconds: 60 },
  doors: { "tools-call": { max_requests: 300, window_seconds: 60 } },
  max_keys: 10000,
};

function rateConfigError(file, field, why) {
  return new Error(`rate-limit config ${file}: field "${field}" ${why}`);
}

function checkRateRule(file, field, raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw rateConfigError(file, field, "must be an object {max_requests, window_seconds}");
  for (const k of Object.keys(raw))
    if (k !== "max_requests" && k !== "window_seconds")
      throw rateConfigError(file, `${field}.${k}`, "is not a known rate-limit field");
  if (!Number.isInteger(raw.max_requests) || raw.max_requests <= 0 || raw.max_requests > 1000000)
    throw rateConfigError(file, `${field}.max_requests`, "must be a positive integer");
  if (!Number.isInteger(raw.window_seconds) || raw.window_seconds <= 0 || raw.window_seconds > 31536000)
    throw rateConfigError(file, `${field}.window_seconds`, "must be a positive integer");
  return { max_requests: raw.max_requests, window_seconds: raw.window_seconds };
}

function loadRateLimitConfig() {
  const file = process.env.HELIX_MCP_RATE_LIMITS || "/etc/helix/rate-limits.json";
  if (!process.env.HELIX_MCP_RATE_LIMITS && !fs.existsSync(file)) return RATE_DEFAULTS;
  if (!fs.existsSync(file)) return RATE_DEFAULTS;
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw rateConfigError(file, "(file)", `is not readable JSON (${e.message})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw rateConfigError(file, "(root)", "must be a JSON object");
  for (const k of Object.keys(parsed))
    if (!["version", "defaults", "doors", "max_keys"].includes(k))
      throw rateConfigError(file, k, "is not a known rate-limit field");
  if (parsed.version !== 1) throw rateConfigError(file, "version", `must be 1, got ${JSON.stringify(parsed.version)}`);
  const doors = {};
  for (const [name, rule] of Object.entries(parsed.doors || {}))
    doors[name] = checkRateRule(file, `doors.${name}`, rule);
  const maxKeys = parsed.max_keys ?? RATE_DEFAULTS.max_keys;
  if (!Number.isInteger(maxKeys) || maxKeys <= 0 || maxKeys > 1000000)
    throw rateConfigError(file, "max_keys", "must be a positive integer");
  return {
    version: 1,
    defaults: checkRateRule(file, "defaults", parsed.defaults ?? RATE_DEFAULTS.defaults),
    doors,
    max_keys: maxKeys,
  };
}

const RATE_CONFIG = loadRateLimitConfig();
const rateBuckets = new Map(); // `${door}\0${key}` -> {count, windowStart}
let rateRefusals = 0;

function rateEvict(now) {
  if (rateBuckets.size < RATE_CONFIG.max_keys) return;
  const winMs = RATE_CONFIG.defaults.window_seconds * 1000;
  for (const [k, b] of rateBuckets) {
    if (rateBuckets.size < RATE_CONFIG.max_keys) break;
    if (now - b.windowStart >= winMs) rateBuckets.delete(k);
  }
  if (rateBuckets.size < RATE_CONFIG.max_keys) return;
  const oldest = [...rateBuckets.entries()].sort((a, b) => a[1].windowStart - b[1].windowStart);
  for (const [k] of oldest) {
    if (rateBuckets.size < RATE_CONFIG.max_keys) break;
    rateBuckets.delete(k);
  }
}

/** Charge one dispatch attempt. Returns null when admitted, else the refusal facts. */
function chargeToolCall(tenant) {
  const door = "tools-call";
  const rule = RATE_CONFIG.doors[door] || RATE_CONFIG.defaults;
  const now = Date.now();
  const windowMs = rule.window_seconds * 1000;
  const id = `${door}\0${tenant || "no-tenant"}`;
  let b = rateBuckets.get(id);
  if (!b || now - b.windowStart >= windowMs) {
    rateEvict(now);
    b = { count: 0, windowStart: now };
    rateBuckets.set(id, b);
  }
  b.count += 1;
  if (b.count > rule.max_requests) {
    rateRefusals += 1;
    return {
      code: "rate_limit_exceeded",
      door,
      retry_after_seconds: Math.max(1, Math.ceil((b.windowStart + windowMs - now) / 1000)),
      limit: rule.max_requests,
      window_seconds: rule.window_seconds,
    };
  }
  return null;
}


/** Run one tool call and report both the JSON-RPC reply and the ledger facts.
 *  Kept in one place so a refusal cannot return a reply without an outcome, and
 *  the recorded outcome cannot drift from what the caller was told. */
async function runToolCall(id, params) {
  const name = params?.name;
  const args = params?.arguments || {};
  const started = Date.now();
  const meta = {
    server: SERVER_NAME,
    tool: name ?? null,
    args,
    outcome: "failed",
    reasonCode: "internal_error",
    reason: "the call did not complete",
    tenant: args.companyId || args.organization_id || null,
    session: args.session_id || null,
    actionId: args.action_id || null,
    receiptRef: null,
    httpStatus: null,
    durationMs: 0,
  };
  const finish = (reply, outcome, reasonCode, reason) => {
    meta.outcome = outcome;
    meta.reasonCode = reasonCode;
    meta.reason = reason;
    meta.durationMs = Date.now() - started;
    return { reply, meta };
  };

  if (ALLOW.length && !ALLOW.includes(name)) {
    return finish(
      rpcError(id, -32602, `tool not granted in this instance: ${name}`),
      "refused",
      "tool_not_granted",
      "this instance is not granted that tool"
    );
  }
  const tool = TOOLS.find((t) => t.name === name);
  const handler = HANDLERS[name];
  if (!tool || !handler) {
    return finish(
      rpcError(id, -32602, `unknown tool: ${name}`),
      "refused",
      "unknown_tool",
      "no such tool is served here"
    );
  }
  // Admission control: charged before required-arg validation and long
  // before the handler runs, so a refused call reaches no API/provider.
  const rateRefusal = chargeToolCall(meta.tenant);
  if (rateRefusal) {
    return finish(
      rpcResult(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: "rate_limited",
              code: rateRefusal.code,
              door: rateRefusal.door,
              retry_after_seconds: rateRefusal.retry_after_seconds,
              limit: rateRefusal.limit,
              window_seconds: rateRefusal.window_seconds,
            }),
          },
        ],
        isError: true,
      }),
      "refused",
      "rate_limited",
      `rate limit exceeded on door ${rateRefusal.door} (limit ${rateRefusal.limit} per ${rateRefusal.window_seconds}s); retry after ${rateRefusal.retry_after_seconds}s`
    );
  }
  const missing = (tool.inputSchema.required || []).filter((k) => args[k] === undefined);
  if (missing.length) {
    return finish(
      rpcResult(id, {
        content: [
          { type: "text", text: JSON.stringify({ error: `missing required: ${missing.join(", ")}` }) },
        ],
        isError: true,
      }),
      "refused",
      "missing_required",
      `missing required: ${missing.join(", ")}`
    );
  }

  let out;
  try {
    out = await handler(args);
  } catch (e) {
    return finish(
      rpcError(id, -32603, String(e?.message || e)),
      "failed",
      "handler_failed",
      "the handler threw before producing a result"
    );
  }

  const local = !!out.local;
  // A 2xx whose body could not be parsed is not a result. `fetchJSON` records that
  // as `{raw}`; treating it as success would hand a caller a page of HTML or an
  // error page labelled as data.
  const malformed =
    !local &&
    out.httpStatus >= 200 &&
    out.httpStatus < 300 &&
    out.body &&
    typeof out.body === "object" &&
    !Array.isArray(out.body) &&
    Object.keys(out.body).length === 1 &&
    typeof out.body.raw === "string";
  // Local tools (dna.*) never touch HTTP, so they carry no http_status and we do
  // not invent one. Their success is the handler's own `ok`. Any 2xx is success: a
  // proposal is a 202 ("recorded, not applied") and a created record is a 201.
  const ok =
    !malformed &&
    (local
      ? !!out.body && out.body.ok !== false
      : out.httpStatus >= 200 && out.httpStatus < 300 && (!out.body || out.body.ok !== false));
  const payload = local
    ? Array.isArray(out.body)
      ? { tool: name, result: out.body }
      : { tool: name, ...(out.body ?? {}) }
    : Array.isArray(out.body)
      ? { tool: name, http_status: out.httpStatus, result: out.body }
      : { tool: name, http_status: out.httpStatus, ...(out.body ?? {}) };
  const reply = rpcResult(id, {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError: !ok,
  });

  meta.httpStatus = local ? null : out.httpStatus;
  meta.receiptRef =
    out?.body?.hold_id || out?.body?.receipt?.id || out?.body?.receipt_id || null;
  if (ok) return finish(reply, "allowed", "ok", "the tool completed");
  const reasonCode = failureCode(out, malformed, local);
  return finish(reply, "failed", reasonCode, failureSentence(reasonCode));
}

/** Name the failure rather than reporting "the tool failed". A caller reading the
 *  ledger needs to tell "the API was down" from "the API was slow" from "the API
 *  answered something unusable": only the first is worth retrying as-is. */
function failureCode(out, malformed, local) {
  if (malformed) return "downstream_malformed_result";
  if (local) return "handler_failed";
  if (!out.httpStatus) return "downstream_unreachable";
  const text = `${out?.body?.error ?? ""}`;
  if (/timeout|timed out|ETIMEDOUT/i.test(text)) return "downstream_timeout";
  if (/missing|required|unknown action|must be|needs /i.test(text)) return "invalid_arguments";
  return "downstream_error";
}

function failureSentence(code) {
  switch (code) {
    case "downstream_unreachable":
      return "the platform API could not be reached";
    case "downstream_timeout":
      return "the platform API did not answer before the deadline";
    case "downstream_malformed_result":
      return "the platform API answered with something that was not a usable result";
    case "invalid_arguments":
      return "the request was refused before any downstream work: an argument was missing or invalid";
    case "handler_failed":
      return "the local handler failed before producing a result";
    default:
      return "the platform API returned an error";
  }
}

async function handle(msg) {
  const { id, method, params } = msg;

  switch (method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      });

    case "notifications/initialized":
    case "notifications/cancelled":
      return null; // notifications take no reply

    case "ping":
      return rpcResult(id, {});

    case "tools/list":
      return rpcResult(id, { tools: VISIBLE_TOOLS });

    case "tools/call": {
      const { reply, meta } = await runToolCall(id, params);
      // The ledger is written after the answer is built, so a `history_list` call
      // never includes itself. A write failure is reported on stderr and does not
      // change the tool's answer: the work already happened or was already refused.
      const written = execHistory.record(meta);
      if (!written.ok) {
        process.stderr.write(`helix-mcp: execution history write failed: ${written.error}\n`);
      }
      return reply;
    }

    default:
      if (id === undefined || id === null) return null; // unknown notification
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}

// ── stdio loop: newline-delimited JSON-RPC ───────────────────────────────────
let buf = "";
let inflight = 0;
let stdinEnded = false;

/** Exit only once every in-flight request has answered and stdout has flushed.
 *  A bare process.exit() on stdin end drops a pending tools/call — the exact
 *  hang a real client sees when it half-closes the pipe right after requesting. */
function exitWhenDrained() {
  if (!stdinEnded || inflight > 0) return;
  process.stdout.write("", () => process.exit(0));
}

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      process.stdout.write(rpcError(null, -32700, "parse error") + "\n");
      continue;
    }
    inflight++;
    handle(msg)
      .then((out) => {
        if (out) process.stdout.write(out + "\n");
      })
      .catch((e) => {
        process.stdout.write(rpcError(msg.id ?? null, -32603, String(e.message || e)) + "\n");
      })
      .finally(() => {
        inflight--;
        exitWhenDrained();
      });
  }
});
process.stdin.on("end", () => {
  stdinEnded = true;
  exitWhenDrained();
});

if (process.env.HELIX_MCP_SELFTEST) {
  process.stderr.write(
    `helix-mcp: api=${API_URL} tools=[${TOOLS.map((t) => t.name).join(", ")}]\n`
  );
}
