/**
 * Presentational lists for the security screen, written with createElement so
 * a plain Node test can render them (see SaveErrorNotice for the pattern).
 * The props are metadata views only: there is no field here that could carry
 * a token value into the markup.
 */
import { createElement, type ReactElement } from 'react'

export interface SecurityTokenView {
  id: string
  label: string
  scopes: string[]
  level: string
  prefix: string
  expiresAt: string
  graceUntil: string | null
  state: string
}

export interface AuditEntryView {
  id: string
  ts: string
  actor: { tenant: string | null; level: string | null; via: string | null }
  decision: string
  reason: string
  scope: string | null
  route: string | null
}

const row: React.CSSProperties = { display: 'flex', gap: '.75rem', alignItems: 'baseline', flexWrap: 'wrap', padding: '.45rem 0', borderBottom: '1px solid var(--line-2)' }

export function SecurityTokenList({ tokens, onRotate, onRevoke }: {
  tokens: SecurityTokenView[]
  onRotate?: (id: string) => void
  onRevoke?: (id: string) => void
}): ReactElement {
  if (tokens.length === 0) return createElement('p', { style: { color: 'var(--fg-2)' } }, 'No scoped tokens yet.')
  return createElement('div', null, tokens.map((t) => createElement('div', { key: t.id, style: row },
    createElement('strong', null, t.label),
    createElement('span', null, `${t.prefix}…`),
    createElement('span', null, `scopes: ${t.scopes.join(', ')}`),
    createElement('span', null, `level: ${t.level}`),
    createElement('span', null, `expires: ${new Date(t.expiresAt).toLocaleString()}`),
    createElement('span', null, `state: ${t.state}`),
    t.graceUntil ? createElement('span', null, `grace until: ${new Date(t.graceUntil).toLocaleString()}`) : null,
    t.state === 'active' && onRotate ? createElement('button', { onClick: () => onRotate(t.id) }, 'Rotate') : null,
    t.state === 'active' && onRevoke ? createElement('button', { onClick: () => onRevoke(t.id) }, 'Revoke') : null,
  )))
}

export function AuditList({ entries }: { entries: AuditEntryView[] }): ReactElement {
  if (entries.length === 0) return createElement('p', { style: { color: 'var(--fg-2)' } }, 'No audit entries yet.')
  return createElement('div', null, [...entries].reverse().map((e) => createElement('div', {
    key: e.id,
    style: { ...row, fontSize: '.82rem' },
  },
    createElement('span', null, new Date(e.ts).toLocaleString()),
    createElement('strong', null, e.decision),
    createElement('span', null, e.reason),
    e.scope ? createElement('span', null, `scope: ${e.scope}`) : null,
    e.route ? createElement('span', null, e.route) : null,
    createElement('span', null, e.actor.tenant ?? e.actor.via ?? ''),
  )))
}
