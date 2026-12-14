/**
 * Tool catalogue read surface (MASTER §11 tools/skills).
 *
 * The declaration is the generated inventory page (`docs/mcp-tool-inventory.md`,
 * produced by infra/gen_mcp_tool_inventory.mjs from the servers' own
 * tools/list answers and kept honest by dna-foundry/mcp/toolInventory.test.js).
 * This service only PARSES that published page — there is no second list to
 * drift. Effect is deny-by-default, mirroring the generator: a tool is
 * read-only only when the page marks it read-only; anything else (including
 * an unclassified row) is consequential.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface CatalogueTool {
  name: string;
  purpose: string;
  inputKeys: string[];
  required: string[];
  effect: "read-only" | "consequential";
}

export interface CatalogueServer {
  name: string;
  tools: CatalogueTool[];
}

export interface ToolCatalogue {
  source: string;
  servers: CatalogueServer[];
  total: number;
  readOnly: number;
  consequential: number;
}

export class ToolCatalogueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolCatalogueError";
  }
}

export function defaultInventoryPath(): string {
  const override = (process.env.HELIX_TOOL_INVENTORY ?? "").trim();
  if (override) return override;
  return join(__dirname, "..", "..", "..", "..", "docs", "mcp-tool-inventory.md");
}

function backticked(cell: string): string[] {
  if (cell.trim() === "—" || cell.trim() === "") return [];
  return [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

export function parseToolInventory(markdown: string): ToolCatalogue {
  const servers: CatalogueServer[] = [];
  let current: CatalogueServer | null = null;
  for (const rawLine of markdown.split("\n")) {
    const heading = /^##\s+`([^`]+)`\s+\(\d+ tools\)/.exec(rawLine.trim());
    if (heading) {
      current = { name: heading[1], tools: [] };
      servers.push(current);
      continue;
    }
    if (!current) continue;
    const line = rawLine.trim();
    if (!line.startsWith("| `")) continue;
    const cells = line.split("\\|").join("\u0001").split("|").map((c) => c.trim().replaceAll("\u0001", "|"));
    // ["", "`tool`", purpose, keys, required, effect, ""]
    if (cells.length < 6) continue;
    const name = cells[1].replaceAll("`", "");
    if (!name) continue;
    const effectCell = cells[cells.length - 2];
    const effect: CatalogueTool["effect"] = /read-only/i.test(effectCell) ? "read-only" : "consequential";
    current.tools.push({
      name,
      purpose: cells[2],
      inputKeys: backticked(cells[cells.length - 4]),
      required: backticked(cells[cells.length - 3]),
      effect,
    });
  }
  const tools = servers.flatMap((s) => s.tools);
  if (servers.length === 0 || tools.length === 0) {
    throw new ToolCatalogueError("tool inventory page declares no servers/tools (expected generated tables under docs/mcp-tool-inventory.md)");
  }
  const readOnly = tools.filter((t) => t.effect === "read-only").length;
  return { source: "docs/mcp-tool-inventory.md", servers, total: tools.length, readOnly, consequential: tools.length - readOnly };
}

export function loadToolCatalogue(path: string = defaultInventoryPath()): ToolCatalogue {
  let markdown: string;
  try {
    markdown = readFileSync(path, "utf8");
  } catch (e) {
    throw new ToolCatalogueError(`tool inventory not readable at ${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return parseToolInventory(markdown);
}
