/**
 * Presentational lists for the §11 absent-module screens (SID identity,
 * communications, avatar/media), written with createElement so a plain
 * Node test can render them (same pattern as SecurityLists).
 *
 * Every list takes an `errorMessage`: a refused/failed fetch renders that
 * named state instead of pretending the list is empty. Views mirror the
 * API payloads exactly (agent bindings, channel grants, generated images)
 * and carry no credential material.
 */
import { createElement, type ReactElement } from 'react'

export interface SidBindingView {
  binding_id: string
  agent_id: string
  runtime: string
  role: string
  status: string
  card_hash: string
  card_version: number
  channels: string[]
  version: number
  created_at: string
}

export interface ChannelGrantView {
  channelType: string
  handle: string
  verified: boolean
  grantedTools: string[]
  requiresApproval: boolean
}

export interface CompanyImageView {
  url: string
  provider: string
  prompt: string
  contentHash: string
  costUsd: number
  generatedAt: string
}

const row: React.CSSProperties = { display: 'flex', gap: '.75rem', alignItems: 'baseline', flexWrap: 'wrap', padding: '.45rem 0', borderBottom: '1px solid var(--line-2)' }
const muted: React.CSSProperties = { color: 'var(--fg-2)' }

function namedState(text: string, isError: boolean): ReactElement {
  return createElement('p', { role: isError ? 'alert' : 'status', style: isError ? { color: 'var(--danger, #b3261e)' } : muted }, text)
}

export function SidBindingList({ bindings, errorMessage }: {
  bindings: SidBindingView[]
  errorMessage?: string | null
}): ReactElement {
  if (errorMessage) return namedState(`Identity bindings could not be loaded: ${errorMessage}`, true)
  if (bindings.length === 0) {
    return namedState('No agent identity bindings for this company yet. Bindings are created by the owner (POST /companies/:id/agents); until one exists no SID agent identity is registered here.', false)
  }
  return createElement('div', null, bindings.map((b) => createElement('div', { key: b.binding_id, style: row },
    createElement('strong', null, b.agent_id),
    createElement('span', null, `${b.runtime} · ${b.role} · ${b.status}`),
    createElement('span', { style: muted }, `card v${b.card_version} · hash ${b.card_hash.slice(0, 12)}…`),
    createElement('span', { style: muted }, `channels: ${b.channels.join(', ') || 'none'}`),
  )))
}

export function ChannelGrantList({ grants, errorMessage }: {
  grants: ChannelGrantView[]
  errorMessage?: string | null
}): ReactElement {
  if (errorMessage) return namedState(`Channels could not be loaded: ${errorMessage}`, true)
  if (grants.length === 0) {
    return namedState('No communication channels are granted on this card yet. Channels come from the card (operations.channels); sends stay approval-gated in the hold queue.', false)
  }
  return createElement('div', null, grants.map((g) => createElement('div', { key: `${g.channelType}:${g.handle}`, style: row },
    createElement('strong', null, g.channelType),
    createElement('span', null, g.handle || '(no handle)'),
    createElement('span', { style: muted }, g.verified ? 'verified' : 'not verified'),
    createElement('span', { style: muted }, `tools: ${g.grantedTools.join(', ')}`),
    createElement('span', { style: muted }, g.requiresApproval ? 'approval-gated' : 'no approval gate'),
  )))
}

export function CompanyImageList({ images, errorMessage }: {
  images: CompanyImageView[]
  errorMessage?: string | null
}): ReactElement {
  if (errorMessage) return namedState(`Media could not be loaded: ${errorMessage}`, true)
  if (images.length === 0) {
    return namedState('No media generated for this company in this server run yet. Generate one below, or check back after a generation succeeds — the API keeps this list in memory.', false)
  }
  return createElement('div', { style: { display: 'flex', gap: '1rem', flexWrap: 'wrap' } }, images.map((img) => createElement('figure', { key: img.contentHash, style: { margin: 0, maxWidth: 220 } },
    createElement('img', { src: img.url, alt: img.prompt, style: { width: '100%', borderRadius: 8, border: '1px solid var(--line-2)' } }),
    createElement('figcaption', { style: { ...muted, fontSize: '.8rem' } },
      `${img.prompt} — ${img.provider}, ${img.generatedAt}`),
  )))
}

export interface AdminHealthView {
  api: { status: string; uptime: number }
  stores: Record<string, number>
  cache: { neural: number }
}

export interface CompanyHealthView {
  ok: boolean
  companyId: string
  score: number
  checks: Record<string, boolean>
  suggestions: string[]
}

export interface AgentNetworkView {
  id: string
  type: string
  company: string | null
  status: string
  capabilities: string[]
  description: string
}

export interface AdminSessionView {
  id: string
  companyId: string
  createdAt: string
  messages: unknown[]
}

export function AdminHealthSummary({ health, errorMessage }: {
  health: AdminHealthView | null
  errorMessage?: string | null
}): ReactElement {
  if (errorMessage) return namedState(`Operator health could not be loaded: ${errorMessage}`, true)
  if (!health) return namedState('No operator health reported yet.', false)
  const stores = Object.entries(health.stores).map(([k, v]) => `${k}: ${v}`).join(' · ')
  return createElement('div', null,
    createElement('div', { style: row },
      createElement('strong', null, `API ${health.api.status}`),
      createElement('span', { style: muted }, `uptime ${Math.round(health.api.uptime)}s`),
      createElement('span', { style: muted }, `neural cache: ${health.cache.neural}`)),
    createElement('p', { style: muted }, `stores — ${stores}`))
}

export function HealthChecksList({ health, errorMessage }: {
  health: CompanyHealthView | null
  errorMessage?: string | null
}): ReactElement {
  if (errorMessage) return namedState(`Card health could not be loaded: ${errorMessage}`, true)
  if (!health) return namedState('No card health reported yet.', false)
  const rows = Object.entries(health.checks).map(([name, ok]) => createElement('div', { key: name, style: row },
    createElement('span', null, ok ? '✓' : '✗'),
    createElement('span', null, name)))
  return createElement('div', null,
    createElement('p', null, `Score ${health.score} for ${health.companyId}`),
    ...rows,
    ...health.suggestions.map((s) => createElement('p', { key: s, style: muted }, `Suggestion: ${s}`)))
}

export function AgentNetworkList({ agents, errorMessage }: {
  agents: AgentNetworkView[]
  errorMessage?: string | null
}): ReactElement {
  if (errorMessage) return namedState(`Agent network could not be loaded: ${errorMessage}`, true)
  if (agents.length === 0) {
    return namedState('No agents reported by the API yet. The network list comes from GET /agents; an empty list means the agent status probe reported none.', false)
  }
  return createElement('div', null, agents.map((a) => createElement('div', { key: a.id, style: row },
    createElement('strong', null, a.id),
    createElement('span', null, `${a.type} · ${a.status}`),
    createElement('span', { style: muted }, a.company ? `company ${a.company}` : 'account-wide'),
    createElement('span', { style: muted }, a.description),
    createElement('span', { style: muted }, `capabilities: ${a.capabilities.join(', ')}`))))
}

export function AdminSessionList({ sessions, errorMessage }: {
  sessions: AdminSessionView[]
  errorMessage?: string | null
}): ReactElement {
  if (errorMessage) return namedState(`Operator sessions could not be loaded: ${errorMessage}`, true)
  if (sessions.length === 0) {
    return namedState('No playground sessions are currently known to the API.', false)
  }
  // Metadata only: session id/company/time/message count. Message contents
  // and any credential material in them are never rendered here.
  return createElement('div', null, sessions.map((s) => createElement('div', { key: s.id, style: row },
    createElement('strong', null, s.id),
    createElement('span', { style: muted }, `${s.companyId} · ${s.createdAt} · ${s.messages.length} messages`))))
}
