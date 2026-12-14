/**
 * Route inventory scanner — reads src/index.ts (the one router) and reports every
 * route with the auth it declares. Used to generate docs/authorization-matrix.md
 * and to fail the build when a route is added without a gate.
 *
 * A regex parser is honest here because the routes are all literal
 * `app.<verb>("<path>", { preHandler: ... }, ...)` declarations on one file.
 */
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const API_DIR = dirname(dirname(fileURLToPath(import.meta.url)));

export function scanRoutes(sourcePath = join(API_DIR, "src/index.ts")) {
  const src = readFileSync(sourcePath, "utf8");
  const lines = src.split("\n");
  const routes = [];
  const re = /app\.(get|post|put|patch|delete)\(\s*"([^"]+)"/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    // The preHandler may sit on this line or the next few (multi-line calls).
    const window = lines.slice(i, i + 4).join(" ");
    let auth = "NONE";
    if (/requireAdmin/.test(window)) auth = "admin";
    else if (/requireOwner/.test(window)) auth = "owner";
    else if (/requireAuth/.test(window)) auth = "auth";
    routes.push({ line: i + 1, method: m[1].toUpperCase(), path: m[2], auth });
  }
  return routes;
}

/** Names a company in the path (the cross-tenant risk surface).
 *
 * `/companies/:id/...` counts too: the param is called `id`, but requireAuth's
 * hint scan treats `id` as a company name, so it is the same risk surface. */
export function namesCompany(path) {
  return /:(companyId|orgId|organizationId)\b/.test(path) || /^\/companies\/:id\b/.test(path);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const routes = scanRoutes();
  const byAuth = routes.reduce((a, r) => ((a[r.auth] = (a[r.auth] ?? 0) + 1), a), {});
  console.log(JSON.stringify({ total: routes.length, byAuth }, null, 2));
  const ungated = routes.filter((r) => r.auth === "NONE");
  for (const r of ungated) console.log(`UNGATED ${r.method} ${r.path} (line ${r.line})`);
}
