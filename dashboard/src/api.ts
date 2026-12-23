/**
 * Typed fetch wrapper for the Fastify DNA Foundry API.
 * The browser always calls the same-origin relative `/api` prefix (Vite dev
 * proxies it; production nginx proxies it). No host or port is hardcoded here.
 */

const BASE = '/api'
const GK_BASE = '/gk'

// Break-glass credentials, in MEMORY ONLY.
//
// These used to live in localStorage. That put a company API key in a place any
// script on the origin can read, and left it there after the browser was closed,
// on a shared laptop, for ever. The passkey session cookie is the real credential
// (HttpOnly, SameSite, server-side expiry); this is the emergency path for a device
// whose WebAuthn is broken, so it lasts exactly as long as the page does.
//
// The cost is honest and visible: a reload asks for the key again. That is the
// point — a credential that survives a reload is a credential on disk.
let breakGlassApiKey = ''
let breakGlassOwnerKey = ''

export function setBreakGlassKeys(apiKey: string, ownerKey?: string): void {
  breakGlassApiKey = apiKey.trim()
  breakGlassOwnerKey = (ownerKey ?? '').trim()
}
export function hasBreakGlassKey(): boolean {
  return breakGlassApiKey !== ''
}
export function clearKeys(): void {
  breakGlassApiKey = ''
  breakGlassOwnerKey = ''
}

/** Sign out, for real.
 *
 *  Three things, and skipping any one of them leaves the user signed in:
 *   - the server must clear the HttpOnly session cookie;
 *   - the break-glass keys must go too, or an in-memory key silently re-authenticates
 *     the very next request and the "sign out" did nothing;
 *   - the page must reload, so in-memory state (cards, agent chat, any open
 *     drawer) does not outlive the session it was loaded under.
 */
export async function signOut(): Promise<void> {
  try {
    await auth.logout()
  } catch {
    // A sign-out that refuses to complete because the network is down is the
    // worst kind. The cookie still expires on its own; drop the keys regardless.
  }
  clearKeys()
  window.location.replace('/dashboard/')
}

// ---------------------------------------------------------------------------
// Session auth — ONE credential.
//
// A passkey login sets an HttpOnly session cookie; every call carries it via
// credentials: 'same-origin'. The server maps the session to the company, so the
// per-company API key is never typed into a browser. The key path above remains
// only as break-glass.
// ---------------------------------------------------------------------------

export interface SessionInfo { ok: boolean; company: string; role: 'owner' | 'company' }

export const auth = {
  me: () => request<SessionInfo>('GET', '/auth/me'),
  loginOptions: () => request<{ ok: boolean; options: any }>('POST', '/auth/login/options', {}),
  loginVerify: (response: unknown) => request<SessionInfo>('POST', '/auth/login/verify', { response }),
  registerOptions: (token: string) =>
    request<{ ok: boolean; company: string; options: any }>('POST', '/auth/register/options', { token }),
  registerVerify: (token: string, response: unknown) =>
    request<SessionInfo>('POST', '/auth/register/verify', { token, response }),
  logout: () => request<{ ok: boolean }>('POST', '/auth/logout', {}),
}

/** Non-throwing session probe — used on load to decide locked vs open. */
export async function sessionInfo(): Promise<SessionInfo | null> {
  try {
    return await auth.me()
  } catch {
    return null
  }
}

/** Credential headers — only for the app API, never for the gatekeeper proxy.
 *  Reads memory, never storage: nothing here can outlive the page. */
function authHeaders(): Record<string, string> {
  const h: Record<string, string> = {}
  if (breakGlassApiKey) h['x-api-key'] = breakGlassApiKey
  if (breakGlassOwnerKey) h['x-owner-key'] = breakGlassOwnerKey
  return h
}

/** fetch against the API with credentials attached and 401 handled once. */
export async function authFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = { ...authHeaders(), ...((init.headers as Record<string, string>) ?? {}) }
  const res = await fetch(`${BASE}${path}`, { credentials: 'same-origin', ...init, headers })
  if (res.status === 401) {
    throw new Error(`unauthorized — missing or invalid API key (${path})`)
  }
  return res
}

/** Stream one agent turn (SSE over POST). Calls onChunk for each delta and
 *  resolves with the full reply. Throws ApiError on 402/403/503 so the caller can
 *  show a real state (e.g. offline) rather than a generic failure. */
export async function agentChat(
  companyId: string,
  message: string,
  onChunk: (text: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  const res = await authFetch(`/agent/chat/${encodeURIComponent(companyId)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message }),
    signal,
  })
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText)
    throw new ApiError('POST', `/agent/chat/${companyId}`, res.status, text)
  }
  const reader = res.body?.getReader()
  if (!reader) throw new Error('streaming is not supported by this browser')
  const dec = new TextDecoder()
  let buf = ''
  let full = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let idx = buf.indexOf('\n\n')
    while (idx >= 0) {
      const frame = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      const line = frame.split('\n').find((l) => l.startsWith('data:'))
      if (line) {
        let f: any = null
        try { f = JSON.parse(line.slice(5).trim()) } catch { f = null }
        if (f) {
          if (f.type === 'chunk' && typeof f.content === 'string') {
            full += f.content
            onChunk(f.content)
          } else if (f.type === 'done' && typeof f.full_response === 'string' && f.full_response) {
            full = f.full_response
          } else if (f.type === 'error') {
            throw new Error(f.message || 'agent error')
          }
        }
      }
      idx = buf.indexOf('\n\n')
    }
  }
  return full
}

/** An API error that KEEPS the status and parsed body, so a caller can act on a
 *  specific response (e.g. 409 card_exists → show a confirm) rather than parse it
 *  back out of a message string. */
export class ApiError extends Error {
  status: number
  body: any
  constructor(method: string, path: string, status: number, raw: string) {
    let parsed: any = null
    try { parsed = JSON.parse(raw) } catch { /* not json */ }
    super(parsed?.message || parsed?.error || raw || `${method} ${path}`)
    this.name = 'ApiError'
    this.status = status
    this.body = parsed
  }
}

async function request<T>(method: string, path: string, body?: unknown, base = BASE): Promise<T> {
  const headers: Record<string, string> = base === BASE ? authHeaders() : {}
  if (body) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${base}${path}`, {
    method,
    credentials: 'same-origin', // carry the session cookie (the passkey login)
    headers,
    body: body ? JSON.stringify(body) : undefined,
  })
  if (res.status === 401) {
    throw new Error(`unauthorized — missing or invalid API key (${method} ${path})`)
  }
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText)
    throw new ApiError(method, path, res.status, text)
  }
  return res.json() as Promise<T>
}

export function get<T>(path: string, base = BASE) {
  return request<T>('GET', path, undefined, base)
}

export function post<T>(path: string, body: unknown, base = BASE) {
  return request<T>('POST', path, body, base)
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CardField {
  value: string | null
  confidence: number         // 0–1
  source: string
  inferred: boolean
}

export interface Special {
  name: string
  description?: string
  price?: string
  valid_from?: string
  valid_until?: string
}

export interface Socials {
  instagram?: string
  facebook?: string
  x?: string
  tiktok?: string
  linkedin?: string
}

export interface BusinessCard {
  id: string
  version: number
  org_id: string
  name: CardField
  tagline?: CardField
  phone?: CardField
  address?: CardField
  website?: CardField
  hours?: CardField
  offerings?: { items: string[] }
  specials?: Special[]
  socials?: Socials
  voice_logo?: { voice?: string }
  policy?: { donts?: string[]; human_confirm?: string[] }
  updated_at?: string
}

export interface Company {
  id: string
  name: string
  cardVersion: number
  lastUpdated: string
}

export interface BuildStatus {
  status: 'ok' | 'failed' | 'building' | 'unknown'
  sha?: string
  ts?: string
  reason?: string
}

export interface HealthResult {
  ok: boolean
  companyId: string
  score: number
  checks: Record<string, boolean>
  suggestions: string[]
}

export interface ChangelogEntry {
  version: number
  timestamp: string
  fieldsChanged: string[]
  mutationType: string
  previousHash: string
  entryHash: string
  author: string
  note?: string
}

export interface Changelog {
  cardId: string
  companyId: string
  entries: ChangelogEntry[]
  headHash: string
}

export interface GreetingResult {
  morning?: string
  afternoon?: string
  evening?: string
  default?: string
  voice?: string
}

export interface Voice {
  id: string
  name: string        // normalised from voiceName at fetch time
  voiceName?: string  // raw field from API (kept for compat)
  provider: 'kokoro' | 'elevenlabs' | 'openai'
  gender?: string
  style?: string
  preview_url?: string
}

export interface ApprovalItem {
  id: string
  action: string
  agent: string
  customer_context: string
  risk_level?: 'low' | 'medium' | 'high'
  created_at: string
  expires_at?: string
  /** The card this hold belongs to — used to scope the per-card approvals tab. */
  card_id?: string
}

/** Raw row returned by SparkGatekeeper's GET /held. */
export interface HeldOperation {
  id: string
  card_id: string
  card_version: number
  acting_hash: string
  org_id?: string
  action_id: string
  action_json: string
  trail_json: string
  proposed_at: string
  expires_at: string
  status: string
}

export interface AuditEntry {
  id: string
  action: string
  decision: 'approved' | 'denied'
  decided_at: string
  decided_by?: string
}

export interface CompileResult {
  ok: boolean
  card_id: string
  version: number
  roles: string[]
  out_dir: string
}

/** Runtime provider/model settings. Keys are never returned — only presence. */
export interface ProviderInfo {
  hasKey: boolean
  source: 'settings' | 'env' | null
  /** The credential REFERENCE, e.g. `env:OPENAI_API_KEY`. Never a value. */
  ref: string | null
  refKind: 'env' | 'file' | 'vault' | 'kms' | null
  /** A literal key is still sitting in the file and is not being used. */
  legacy: boolean
  models: string[]
}
export interface SettingsResponse {
  ok: boolean
  provider: string
  model: string
  providers: Record<string, ProviderInfo>
  legacy: { count: number; providers: string[]; reason: string | null }
  refHelp: string
}

// ---------------------------------------------------------------------------
// API surface
// ---------------------------------------------------------------------------

export interface PlaygroundMessage {
  id: string
  role: 'customer' | 'agent' | 'system'
  content: string
  timestamp: string
  cardSectionsUsed?: string[]
  gateTriggered?: boolean
  gateReason?: string
}

export interface TestResult {
  test: string
  passed: boolean
  detail: string
}

export interface PlaygroundSession {
  id: string
  companyId: string
  cardVersion: number
  createdAt: string
  messages: PlaygroundMessage[]
  persona?: string
  testResults: TestResult[]
}

function cardField(value: unknown, conf: number, inferred = false): CardField {
  const s = typeof value === 'string' ? value.trim() : ''
  return { value: s || null, confidence: conf, source: 'extractor', inferred }
}

/** The API returns a camelCase ExtractedCard (organizationId, identity.name, …);
 *  the UI's BusinessCard is a flat CardField shape. Normalise in ONE place so
 *  every page consumes the same object — otherwise the review form renders empty
 *  and navigation targets `/card/undefined`. */
export function normalizeCard(raw: any): BusinessCard {
  const identity = raw?.identity ?? {}
  const voice = raw?.voice ?? {}
  const ops = raw?.operations ?? {}
  const prov = raw?.field_provenance ?? {}
  const conf = (k: string) => (typeof prov?.[k]?.confidence === 'number' ? prov[k].confidence : 0.5)
  const inf = (k: string) => Boolean(prov?.[k]?.inferred)
  const offerings = Array.isArray(raw?.offerings) ? raw.offerings : []
  return {
    id: raw?.id ?? '',
    version: raw?.version ?? 1,
    org_id: raw?.organizationId ?? raw?.org_id ?? raw?.organization_id ?? '',
    name:    cardField(identity.name, conf('identity.name'), inf('identity.name')),
    tagline: cardField(identity.tagline, conf('identity.tagline'), inf('identity.tagline')),
    phone:   cardField(identity.phone, conf('identity.phone'), inf('identity.phone')),
    address: cardField(identity.location, conf('identity.location'), inf('identity.location')),
    website: cardField(identity.website, conf('identity.website'), inf('identity.website')),
    hours:   cardField(ops.hours, conf('operations.hours'), inf('operations.hours')),
    offerings: { items: offerings.map((o: any) => o?.name).filter(Boolean) },
    specials: Array.isArray(raw?.specials) ? raw.specials : [],
    socials: identity.socials ?? {},
    voice_logo: { voice: voice.personality ?? '' },
    policy: {
      donts: Array.isArray(voice.donts) ? voice.donts : [],
      human_confirm: Array.isArray(raw?.policy_donts) ? raw.policy_donts : [],
    },
    updated_at: raw?.createdAt ?? raw?.updated_at,
  }
}

// ---- Per-business AI settings -------------------------------------------

export interface AiAspect { key: string; label: string; hint: string }

export interface AiKeyInfo {
  hasKey: boolean
  source: 'business' | 'account' | 'env' | null
  /** The reference stored for this business, if any. Never a value. */
  ref: string | null
  refKind: 'env' | 'file' | 'vault' | 'kms' | null
  /** A literal key is still in ai.json and is not used. */
  legacy: boolean
  models: string[]
}

export interface AiEffective { provider: string; model: string; source: string }

export interface CompanyAiResponse {
  ok: boolean
  orgId: string | null
  provider: string | null
  model: string | null
  scopes: Record<string, { provider?: string; model?: string }>
  effective: Record<string, AiEffective>
  keys: Record<string, AiKeyInfo>
  legacy: { count: number; providers: string[] }
  aspects: AiAspect[]
  providers: string[]
  account: { provider: string; model: string }
  budgetCredits: number
}

export interface CompanyAiPatch {
  provider?: string | null
  model?: string | null
  scopes?: Record<string, { provider?: string | null; model?: string | null }>
  keys?: Record<string, string>
  budgetCredits?: number | null
}

export interface Landing { slug: string; title: string; url: string; createdAt?: string }

export const api = {
  // Extraction & compilation
  extract: async (url: string, replace = false) =>
    normalizeCard(await post<any>('/extract', replace ? { url, replace: true } : { url })),

  compile: (cardId: string, companyId: string) =>
    post<CompileResult>('/compile', { cardId, companyId }),

  // Greeting
  greeting: (cardId: string, companyId: string) =>
    post<GreetingResult>('/greeting', { cardId, companyId }),

  // Voices
  voices: async (): Promise<Voice[]> => {
    const raw = await get<any[]>('/voices')
    return raw.map((v) => ({ ...v, name: v.name ?? v.voiceName ?? v.id }))
  },

  // Health
  health: (companyId: string) =>
    get<HealthResult>(`/health/${companyId}`),

  // Changelog
  changelog: (companyId: string) =>
    get<Changelog>(`/changelog/${companyId}`),

  /** Verify the hash chain of a company's changelog. */
  verifyChangelog: (companyId: string) =>
    get<{ valid: boolean; brokenAt?: number; error?: string }>(`/changelog/${companyId}/verify`),

  /** Changelog rendered as markdown (text/plain, not JSON). */
  changelogMarkdown: async (companyId: string): Promise<string> => {
    const res = await fetch(`${BASE}/changelog/${companyId}/markdown`)
    if (!res.ok) throw new Error(`GET /changelog/${companyId}/markdown → ${res.status}`)
    return res.text()
  },

  // Build status
  buildStatus: () => get<BuildStatus>('/build-status'),

  // Companies (new endpoint added to backend)
  listCompanies: () => get<Company[]>('/companies'),

  // Cards
  getCard: async (cardId: string) => normalizeCard(await get<any>(`/cards/${cardId}`)),

  /** Raw card — everything the API returns, incl. provenance, visual identity,
   *  offerings, strategy and customers. Used by the Card/Overview tabs. */
  getCardRaw: (cardId: string) => get<any>(`/cards/${cardId}`),

  /** Generated landing site for a company (if one has been produced). */
  getSite: (companyId: string) => get<any>(`/site/${companyId}`),

  /** Owner edit. The server never writes the card directly: PATCH records a
   *  proposal (202) and the confirm step applies it — merging, marking named
   *  provenance keys owner-confirmed, bumping the version and logging the
   *  changelog. Two calls, one user action. */
  updateCard: async (cardId: string, patch: Record<string, unknown>, confirm: string[] = [], summary?: string) => {
    const made = await request<{ ok: boolean; status: string; proposal: { id: string } }>(
      'PATCH', `/cards/${cardId}`, { patch, confirm, author: 'owner', summary })
    return request<{ ok: boolean; card: any; fieldsChanged: string[] }>(
      'POST', `/cards/${cardId}/proposals/${made.proposal.id}/confirm`)
  },

  // SparkGatekeeper (proxied at /gk → 127.0.0.1:9100)
  // The gatekeeper's real contract: GET /held, POST /held/:id/deny,
  // POST /held/:id/challenge + /held/:id/approve (WebAuthn, fail-closed).
  gkQueue: async () => {
    const held = await request<HeldOperation[]>('GET', '/held', undefined, GK_BASE)
    const pending: ApprovalItem[] = held.map((h) => {
      let action = h.action_id
      let context = h.action_json
      let risk: 'low' | 'medium' | 'high' | undefined
      try {
        const a = JSON.parse(h.action_json)
        action = a.tool ?? a.kind ?? a.action ?? h.action_id
        const p = a.payload && typeof a.payload === 'object' ? a.payload : null
        context = p ? `${a.tool ?? a.kind}: ${JSON.stringify(p)}` : (a.summary ?? h.action_json)
        if (a.risk === 'low' || a.risk === 'medium' || a.risk === 'high') risk = a.risk
      } catch { /* keep raw */ }
      return {
        id: h.id,
        action: String(action),
        agent: h.acting_hash ? h.acting_hash.slice(0, 12) : h.card_id,
        customer_context: String(context),
        risk_level: risk,
        created_at: h.proposed_at,
        expires_at: h.expires_at,
        card_id: h.card_id,
      }
    })
    return { pending, audit: [] as AuditEntry[] }
  },

  /** Step 1 of approval: fetch the WebAuthn assertion challenge for a hold.
   *  POST, not GET — the gatekeeper route is post(held_challenge). */
  gkChallenge: (id: string) =>
    request<any>('POST', `/held/${id}/challenge`, undefined, GK_BASE),

  /** Step 2 of approval: post the WebAuthn assertion. The gatekeeper verifies
   *  it server-side; a missing/invalid credential is refused (fail-closed). */
  gkApprove: (id: string, credential: unknown) =>
    request<{ ok: boolean }>('POST', `/held/${id}/approve`, { credential }, GK_BASE),

  gkDeny: (id: string) =>
    request<{ denied: boolean }>('POST', `/held/${id}/deny`, undefined, GK_BASE),

  // Approver-passkey enrollment. /setup/finish answers 200 with an EMPTY body,
  // so it can't go through request<T>() (which always parses JSON).
  gkSetupChallenge: (userId: string, displayName: string) =>
    request<any>('POST', '/setup/challenge', { user_id: userId, display_name: displayName }, GK_BASE),

  gkSetupFinish: async (userId: string, credential: unknown) => {
    const res = await fetch(`${GK_BASE}/setup/finish`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ user_id: userId, credential }),
    })
    if (!res.ok) {
      const t = await res.text().catch(() => res.statusText)
      throw new Error(`POST /setup/finish → ${res.status}: ${t}`)
    }
  },


  // Playground
  playgroundCreate: (companyId: string, cardId: string, persona?: string) =>
    post<PlaygroundSession>('/playground/session', { companyId, cardId, persona }),

  playgroundMessage: (sessionId: string, message: string, companyId?: string) =>
    post<PlaygroundMessage>('/playground/message', { sessionId, message, companyId }),

  playgroundTest: (sessionId: string) =>
    post<{ ok: boolean; results: TestResult[] }>('/playground/test', { sessionId }),

  playgroundClear: (sessionId: string) =>
    request<{ ok: boolean }>('DELETE', `/playground/session/${sessionId}`),

  playgroundSessions: (companyId: string) =>
    get<PlaygroundSession[]>(`/playground/sessions/${companyId}`),

  // Content pipeline
  contentPrd: (companyId: string, cardId: string, goal: string, channels: string[]) =>
    post<{ ok: boolean; prd: any }>('/content/prd', { companyId, cardId, goal, channels }),

  contentGenerate: (companyId: string, cardId: string, prd: any) =>
    post<{ ok: boolean; assets: any[] }>('/content/generate', { companyId, cardId, prd }),

  contentApprove: (assetId: string, companyId: string) =>
    post<{ ok: boolean; holdQueueId: string }>(`/content/approve/${assetId}`, { companyId }),

  getAsset: (assetId: string) =>
    get<any>(`/content/assets/${assetId}`),

  // Scheduling
  scheduleAsset: (assetId: string, companyId: string, publishAt: string) =>
    post<{ ok: boolean; scheduled: any }>(`/content/schedule/${assetId}`, { companyId, publishAt }),

  getScheduled: (companyId: string) =>
    get<{ ok: boolean; scheduled: any[] }>(`/content/schedule/${companyId}`),

  cancelSchedule: (assetId: string) =>
    request<{ ok: boolean }>('DELETE', `/content/schedule/${assetId}`),

  // Campaign export
  campaignExport: (campaignId: string) =>
    get<any>(`/content/campaign/${campaignId}/zip`),

  // Site generator.
  //
  // Two genuinely different actions, kept apart on purpose:
  //   publishSite  POST /site/generate — Hugo build + rsync to the web root. This
  //                is the page a visitor loads at /b/<id>/, and the only thing a
  //                QR code or NFC tag can point at (both need to work for someone
  //                who has no API key). Charged, but only after a real build.
  //   previewSite  POST /site/preview  — LLM single-file draft held in memory.
  //                Private, never charged, for looking before you publish.
  // The tab used to publish and then iframe the PREVIEW url, so a perfectly good
  // published page rendered as `no preview generated for company`.
  publishSite: (companyId: string) =>
    post<{ ok: boolean; companyId: string; url: string; buildMs: number; creditsCharged: number }>(
      '/site/generate', { companyId }),

  previewSite: (companyId: string) =>
    post<{ ok: boolean; companyId: string; previewUrl: string; generatedAt: string }>(
      '/site/preview', { companyId }),

  listSites: () =>
    get<{ ok: boolean; companies: string[]; published: string[]; publicBase: string }>('/sites'),

  // Landing pages — ADDITIVE. Each is its own artifact served at /l/<id>/<slug>/,
  // beside the card's directory page at /b/<id>/. Creating one never replaces the
  // directory page; the directory entry is untouched by anything here.
  listLandings: (companyId: string) =>
    get<{ ok: boolean; base: string; landings: Landing[] }>(`/landings/${encodeURIComponent(companyId)}`),
  createLanding: (companyId: string, title?: string) =>
    post<{ ok: boolean; url: string; landing: Landing }>(
      `/landing/${encodeURIComponent(companyId)}`, { title }),
  deleteLanding: (companyId: string, slug: string) =>
    request<{ ok: boolean }>(
      'DELETE', `/landing/${encodeURIComponent(companyId)}/${encodeURIComponent(slug)}`),

  // Runtime settings — provider / model / API keys
  getSettings: () => get<SettingsResponse>('/settings'),
  saveSettings: (body: {
    provider?: string; model?: string; keys?: Record<string, string>; key_refs?: Record<string, string>
  }) =>
    request<SettingsResponse>('PUT', '/settings', body),

  // Per-business AI — which model each aspect of THIS business runs on.
  getCompanyAi: (orgId: string) =>
    get<CompanyAiResponse>(`/settings/${encodeURIComponent(orgId)}`),
  saveCompanyAi: (orgId: string, body: CompanyAiPatch) =>
    request<CompanyAiResponse>('PUT', `/settings/${encodeURIComponent(orgId)}`, body),

  // Public directory — anonymous, read-only approved listings.
  directoryList: () => get<DirectoryIndex>('/directory'),
  directoryCard: (cardId: string) =>
    get<PublicDirectoryCard>(`/directory/cards/${encodeURIComponent(cardId)}`),
  directoryBundle: (hash: string) =>
    get<Record<string, unknown>>(`/directory/bundles/${encodeURIComponent(hash)}`),

  // Public submit-card intake — no login, stored as untrusted draft.
  directorySubmit: (body: Record<string, unknown>) =>
    post<DirectorySubmitResult>('/directory/submissions', body),

  // Public directory concierge (SSE stream, bounded per-IP server-side).
  directoryChat: (message: string, onChunk: (text: string) => void, signal?: AbortSignal) =>
    streamPublicDirectoryChat(message, onChunk, signal),

  // Internal review/listing actions. Server-side owner/operator auth only.
  directoryReviewQueue: () => internalJson<DirectoryReviewQueue>('GET', '/directory/review/queue'),
  directoryApprove: (submissionId: string, reason?: string | null) =>
    internalJson<DirectoryReviewResult>(
      'POST', `/directory/review/submissions/${encodeURIComponent(submissionId)}/approve`,
      { reason: reason ?? null }),
  directoryReject: (submissionId: string, reason: string) =>
    internalJson<DirectoryReviewResult>(
      'POST', `/directory/review/submissions/${encodeURIComponent(submissionId)}/reject`,
      { reason }),
  directoryPublishListing: (submissionId: string) =>
    internalJson<DirectoryPublishResult>(
      'POST', `/directory/review/submissions/${encodeURIComponent(submissionId)}/listing`, {}),
  directoryDemote: (body: { card_id?: string; listing_id?: string; reason?: string }) =>
    internalJson<{ ok: boolean; removed: Array<{ listing_id: string; card_id: string }>; receipt: DirectoryReceipt }>(
      'POST', '/directory/listings/demote', body),
}

// ---------------------------------------------------------------------------
// Public directory / submit-card / review types
// ---------------------------------------------------------------------------

export interface DirectoryDoors {
  qr?: string
  chat?: string
  call?: string
}

export interface DirectoryBundleRef {
  format: 'card-public-bundle/0.2'
  uri: string
  hash: string
  signature: { alg: 'ed25519'; key_id: string; public_key: string; value: string }
}

export interface DirectoryCardSummary {
  card_id: string
  card_version: number
  card_hash: string
  acting_hash: string
  status: 'approved'
  listed: boolean
  listed_at: string
  name: string | null
  tagline: string | null
  public_view: Record<string, unknown>
  view_hash: string
  signed_at: string
  doors: DirectoryDoors
  public_bundle: DirectoryBundleRef
}

export interface DirectoryIndex {
  ok: boolean
  format: 'card-listing-index/0.2'
  cards: DirectoryCardSummary[]
  count: number
}

export interface PublicDirectoryCard extends DirectoryCardSummary {
  listing: Record<string, unknown>
}

export interface DirectorySubmitResult {
  ok: boolean
  submission_id: string
  submitted_at: string
  state: 'draft'
  decision: null
  listed: false
  trusted: false
}

export interface DirectoryDecision {
  at: string
  by: string
  reason: string | null
}

export interface DirectorySubmission {
  format: 'card-submission/0.2'
  submission_id: string
  submitted_at: string
  state: 'draft' | 'approved' | 'rejected'
  decision: DirectoryDecision | null
  card_format: string
  card: Record<string, any>
  public_bundle: Record<string, any>
  doors: DirectoryDoors
}

export interface DirectoryListing {
  format: 'card-listing/0.2'
  listing_id: string
  card_id: string
  card_version: number
  card_hash: string
  acting_hash: string
  public_bundle: { format: string; uri: string; hash: string; signature: Record<string, unknown> }
  doors: DirectoryDoors
  listed_at: string
}

export interface DirectoryReceipt {
  id: string
  kind: string
  at: string
  actor: string
  card_id: string | null
  card_hash: string | null
  card_version: number | null
  submission_id?: string
  listing_id?: string | null
  bundle_hash?: string | null
  reason?: string | null
  previous_receipt_hash: string
  receipt_hash: string
}

export interface DirectoryReviewQueue {
  ok: boolean
  submissions: DirectorySubmission[]
  listings: DirectoryListing[]
  receipts: DirectoryReceipt[]
  verified_receipts: Array<{ ok: boolean; code: string | null; errors: string[] }>
}

export interface DirectoryReviewResult {
  ok: boolean
  submission: DirectorySubmission
  receipt: DirectoryReceipt
  listed: false
}

export interface DirectoryPublishResult {
  ok: boolean
  listing: DirectoryListing
  receipt: DirectoryReceipt
  already_listed: boolean
}

async function internalJson<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await authFetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  if (!res.ok) throw new ApiError(method, path, res.status, text)
  return JSON.parse(text) as T
}

async function streamPublicDirectoryChat(
  message: string,
  onChunk: (text: string) => void,
  signal?: AbortSignal,
): Promise<string> {
  const res = await fetch(`${BASE}/directory/chat`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message }),
    signal,
  })
  if (!res.ok) {
    const text = await res.text().catch(() => res.statusText)
    throw new ApiError('POST', '/directory/chat', res.status, text)
  }
  const reader = res.body?.getReader()
  if (!reader) throw new Error('streaming is not supported by this browser')
  const dec = new TextDecoder()
  let buf = ''
  let full = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    let idx = buf.indexOf('\n\n')
    while (idx >= 0) {
      const frame = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      const line = frame.split('\n').find((l) => l.startsWith('data:'))
      if (!line) continue
      let f: any = null
      try { f = JSON.parse(line.slice(5).trim()) } catch { f = null }
      if (!f) continue
      if (f.type === 'chunk' && typeof f.content === 'string') {
        full += f.content
        onChunk(f.content)
      } else if (f.type === 'done' && typeof f.full_response === 'string' && f.full_response) {
        full = f.full_response
      } else if (f.type === 'error') {
        throw new Error(f.message || 'directory chat error')
      }
    }
    idx = buf.indexOf('\n\n')
  }
  return full
}
