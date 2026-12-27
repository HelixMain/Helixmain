import type { FastifyInstance, preHandlerHookHandler } from "fastify";
import { importCanonicalDraft, mayWriteDraft } from "../services/draftImport";

type AuthContext = { companyId?: string; level?: string; via?: string };

export function registerDraftImportRoute(app: FastifyInstance, options: {
  companiesRoot: string;
  preHandler: preHandlerHookHandler | preHandlerHookHandler[];
  authFor: (request: any) => AuthContext | undefined;
  portfolioFor: (auth: AuthContext) => string[];
}) {
  app.post("/companies/:companyId/card/import-draft", { preHandler: options.preHandler }, async (request, reply) => {
    const { companyId } = request.params as { companyId: string };
    const auth = options.authFor(request);
    if (!mayWriteDraft(auth, companyId, auth ? options.portfolioFor(auth) : []))
      return reply.code(403).send({ ok: false, error: "owner credential is not authorized for this company" });
    const body = (request.body ?? {}) as { source_markdown?: string; canonical_payload?: Record<string, unknown>; field_provenance?: Record<string, any> };
    if (!body.canonical_payload || typeof body.canonical_payload !== "object" || Array.isArray(body.canonical_payload) || !body.field_provenance || typeof body.field_provenance !== "object")
      return reply.code(400).send({ ok: false, error: "canonical_payload and field_provenance are required" });
    const result = await importCanonicalDraft({
      companiesRoot: options.companiesRoot, companyId,
      sourceMarkdown: String(body.source_markdown ?? ""),
      payload: body.canonical_payload, fieldProvenance: body.field_provenance,
    });
    if (!result.ok) return reply.code(result.conflict ? 409 : 400).send(result);
    return reply.code(result.unchanged ? 200 : 201).send(result);
  });
}
