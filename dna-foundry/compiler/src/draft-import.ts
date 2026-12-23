import { createHash } from "crypto";

/** Conservative importer for steward CARD.md drafts. Only unambiguous identity
 * facts are mapped. The complete draft is retained as source evidence. */
export function importDraftMarkdown(markdown: string, slug: string, prior?: any): any {
  if (!/\bDRAFT\b/i.test(markdown.slice(0, 1200))) throw new Error("source is not marked DRAFT");
  if (!/\|\s*Field\s*\|\s*Value\s*\|/i.test(markdown)) throw new Error("unsupported draft format");
  const heading = markdown.match(/^#\s+CARD\.md\s+[—-]\s+(.+?)\s*$/m);
  if (!heading) throw new Error("draft business name is missing");
  const name = heading[1].replace(/\s*\(DRAFT.*\)$/i, "").trim();
  const websiteRow = markdown.match(/^\|\s*Website\s*\|\s*([^|]+)\|/im);
  const websiteText = websiteRow?.[1].trim();
  const website = websiteText && websiteText !== "`null`" && websiteText.toLowerCase() !== "null"
    ? websiteText.replace(/^`|`$/g, "") : null;
  const versionText = markdown.match(/^\|\s*`?card_version`?\s*\|\s*`?(\d+)`?\s*\|/im)?.[1];
  const oldVersion = Number(prior?.version || 0);
  const version = oldVersion + 1;
  const createdAt = markdown.match(/^\|\s*`?last_mutation_at`?\s*\|\s*([^|]+)\|/im)?.[1].trim().replace(/^`|`$/g, "") || "1970-01-01T00:00:00Z";
  const draftHash = createHash("sha256").update(markdown, "utf8").digest("hex");
  const provenance: Record<string, any> = {
    "identity.name": { sources: [`draft:${slug}#identity`, `sha256:${draftHash}`], confidence: 1, extractor_agent: "draft-import", extracted_at: "unknown" },
    draft_import: { sources: [`draft:${slug}`, `sha256:${draftHash}`], confidence: 1, extractor_agent: "draft-import", extracted_at: "unknown" },
  };
  if (website) provenance["identity.website"] = { sources: [`draft:${slug}#identity`], confidence: 1, extractor_agent: "draft-import", extracted_at: "unknown" };
  const identity = { ...(prior?.identity || {}) };
  const priorProv = prior?.field_provenance || {};
  if (priorProv["identity.name"]?.state !== "owner_confirmed") identity.name = name;
  if (website && priorProv["identity.website"]?.state !== "owner_confirmed") identity.website = website;
  const field_provenance = { ...priorProv };
  field_provenance.draft_import = provenance.draft_import;
  if (priorProv["identity.name"]?.state !== "owner_confirmed") field_provenance["identity.name"] = provenance["identity.name"];
  if (website && priorProv["identity.website"]?.state !== "owner_confirmed") field_provenance["identity.website"] = provenance["identity.website"];
  return {
    ...(prior || {}), id: slug, organization_id: slug, version, previous_version: oldVersion || null,
    ...(prior?.hash ? { previous_hash: prior.hash } : {}), status: "draft", created_at: createdAt,
    identity, offerings: prior?.offerings || [], policies: prior?.policies || [], operations: prior?.operations || {}, field_provenance,
  };
}
