/**
 * The security screen must never receive a secret (MASTER §11 hard rule).
 *
 * Three proofs: the page renders its heading and state (not a blank route);
 * no credential value is read out of a response, stored, or placed in the
 * markup; and nothing on this path touches localStorage — the session cookie
 * is the credential, and break-glass keys live in memory only (api.ts).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SecurityTokenList, AuditList } from '../src/components/SecurityLists.ts'

const DASHBOARD = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(DASHBOARD, rel), 'utf8')

test('the security screen is a real route and renders', () => {
  const app = read('src/App.tsx')
  assert.match(app, /path="security"\s+element=\{<SecurityPage/)
  assert.match(read('src/pages/SettingsLayout.tsx'), /\/settings\/security/)
  assert.match(read('src/pages/SecurityPage.tsx'), /Token values are never shown here/)
  const html = renderToStaticMarkup(createElement(SecurityTokenList, { tokens: [{
    id: 'abc123', label: 'reader', scopes: ['read'], level: 'company', prefix: 'hk_sc_abc123_',
    expiresAt: '2030-01-01T00:00:00Z', graceUntil: null, state: 'active',
  }] }))
  assert.match(html, /reader/)
  assert.match(html, /hk_sc_abc123_…/)
  assert.match(html, /scopes: read/)
  const auditHtml = renderToStaticMarkup(createElement(AuditList, { entries: [{
    id: 'aud_1', ts: '2026-12-14T00:00:00Z', actor: { tenant: 'acme', level: 'owner', via: 'session' },
    decision: 'refused', reason: 'auth_scope_denied', scope: 'cards:write', route: 'PATCH /cards/x',
  }] }))
  assert.match(auditHtml, /auth_scope_denied/)
})

test('no token value is read, kept or rendered by the screen', () => {
  const page = read('src/pages/SecurityPage.tsx')
  assert.ok(!/\.token\b/.test(page), 'the page must not read a token value out of any response')
  assert.ok(!/tokenHash|api[_-]?key|secret/i.test(page.replace(/never shown|Token values are never|token value/gi, '')), 'no secret material in the screen')
  assert.ok(!/localStorage\s*[.(]/.test(page) && !/sessionStorage\s*[.(]/.test(page), 'the screen stores nothing in web storage')
  // The view type the API payload is read into carries metadata only.
  assert.match(read('src/components/SecurityLists.ts'), /interface SecurityTokenView \{[^}]*prefix: string/)
  for (const forbidden of ['token:', 'tokenHash', 'value: string']) {
    assert.ok(!new RegExp(`interface SecurityTokenView \\{[^}]*${forbidden.replace(':', '\\:')}`).test(read('src/components/SecurityLists.ts')), `view must not carry ${forbidden}`)
  }
})

test('a rotation on this screen discards the issued value and says so', () => {
  const page = read('src/pages/SecurityPage.tsx')
  assert.match(page, /\/rotate/)
  assert.match(page, /not shown here/, 'the operator is told the value goes to the caller, not the screen')
  assert.match(page, /SaveErrorNotice/, 'a refused rotation is visible, not silent')
})
