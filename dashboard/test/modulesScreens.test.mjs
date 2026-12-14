/**
 * MASTER section 11 first slice: SID identity, communications and
 * avatar/media are real screens on existing endpoints.
 *
 * Proofs: each is a registered route with a nav tab; each list renders
 * real API-shaped data; an empty list renders the named empty state
 * (what is missing and which endpoint creates it); a refused fetch
 * renders the named error state (role=alert) instead of pretending
 * empty. Pages must fetch the real paths and surface failures via
 * SaveErrorNotice — no fake data, no placeholder screens.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { SidBindingList, ChannelGrantList, CompanyImageList, MemoryKnowledgeList, ToolCatalogueList } from '../src/components/ModuleLists.ts'

const DASHBOARD = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(DASHBOARD, rel), 'utf8')

test('the three module screens are real routes reachable from the settings nav', () => {
  const app = read('src/App.tsx')
  assert.match(app, /path="identity"\s+element=\{<SidIdentityPage/)
  assert.match(app, /path="communications"\s+element=\{<CommunicationsPage/)
  assert.match(app, /path="media"\s+element=\{<AvatarMediaPage/)
  const layout = read('src/pages/SettingsLayout.tsx')
  assert.match(layout, /\/settings\/identity/)
  assert.match(layout, /\/settings\/communications/)
  assert.match(layout, /\/settings\/media/)
})

test('pages fetch the existing endpoints and name failures, never fake data', () => {
  assert.match(read('src/pages/SidIdentityPage.tsx'), /\/companies\/\$\{companyId\}\/agents/)
  assert.match(read('src/pages/CommunicationsPage.tsx'), /\/channels\/\$\{companyId\}/)
  const media = read('src/pages/AvatarMediaPage.tsx')
  assert.match(media, /\/images\/\$\{companyId\}/)
  assert.match(media, /\/images\/generate/)
  for (const page of ['SidIdentityPage', 'CommunicationsPage', 'AvatarMediaPage']) {
    const src = read(`src/pages/${page}.tsx`)
    assert.match(src, /describeSaveFailure/, `${page} names fetch failures`)
    assert.match(src, /SaveErrorNotice/, `${page} shows the failure notice`)
    assert.ok(!/mock|dummy|placeholder lorem|sample-data/i.test(src), `${page} carries no fake data`)
  }
})

test('SID identity list renders bindings and names the empty state', () => {
  const html = renderToStaticMarkup(createElement(SidBindingList, { bindings: [{
    binding_id: 'bind_12345678', agent_id: 'front-desk-1', runtime: 'openbot', role: 'front-desk',
    status: 'active', card_hash: 'abcdef0123456789', card_version: 3, channels: ['messaging'],
    version: 1, created_at: '2026-12-14T00:00:00Z',
  }] }))
  assert.match(html, /front-desk-1/)
  assert.match(html, /abcdef012345…/)
  const empty = renderToStaticMarkup(createElement(SidBindingList, { bindings: [] }))
  assert.match(empty, /No agent identity bindings for this company yet/)
  assert.match(empty, /POST \/companies\/:id\/agents/)
})

test('communications list renders grants and names the empty state', () => {
  const html = renderToStaticMarkup(createElement(ChannelGrantList, { grants: [{
    channelType: 'email', handle: 'hi@acme.test', verified: true,
    grantedTools: ['email.draft', 'email.send'], requiresApproval: true,
  }] }))
  assert.match(html, /hi@acme\.test/)
  assert.match(html, /email\.send/)
  assert.match(html, /approval-gated/)
  const empty = renderToStaticMarkup(createElement(ChannelGrantList, { grants: [] }))
  assert.match(empty, /No communication channels are granted/)
})

test('media list renders images and names the empty state', () => {
  const html = renderToStaticMarkup(createElement(CompanyImageList, { images: [{
    url: 'https://example.test/img.png', provider: 'fake-provider', prompt: 'a red mascot',
    contentHash: 'hash1', costUsd: 0.01, generatedAt: '2026-12-14T00:00:00Z',
  }] }))
  assert.match(html, /a red mascot/)
  assert.match(html, /img\.png/)
  const empty = renderToStaticMarkup(createElement(CompanyImageList, { images: [] }))
  assert.match(empty, /No media generated for this company/)
  assert.match(empty, /in memory/)
})

test('a refused fetch renders the named error state on every list', () => {
  for (const [List, props, label] of [
    [SidBindingList, { bindings: [] }, 'Identity bindings could not be loaded'],
    [ChannelGrantList, { grants: [] }, 'Channels could not be loaded'],
    [CompanyImageList, { images: [] }, 'Media could not be loaded'],
  ]) {
    const html = renderToStaticMarkup(createElement(List, { ...props, errorMessage: 'card not found (HTTP 404)' }))
    assert.match(html, /role="alert"/, label)
    assert.match(html, /card not found \(HTTP 404\)/, label)
    assert.ok(html.includes(label), label)
  }
})

test('developer console and agent network are real routes on existing endpoints', async () => {
  const app = read('src/App.tsx')
  assert.match(app, /path="console"\s+element=\{<DevConsolePage/)
  assert.match(app, /path="network"\s+element=\{<AgentNetworkPage/)
  const layout = read('src/pages/SettingsLayout.tsx')
  assert.match(layout, /\/settings\/console/)
  assert.match(layout, /\/settings\/network/)
  const consoleSrc = read('src/pages/DevConsolePage.tsx')
  assert.match(consoleSrc, /\/admin\/health/)
  assert.match(consoleSrc, /\/admin\/sessions/)
  assert.match(consoleSrc, /\/health\/\$\{companyId\}/)
  assert.match(read('src/pages/AgentNetworkPage.tsx'), /get<\{ agents: AgentNetworkView\[\] \db>|\/agents/)
  assert.match(read('src/pages/AgentNetworkPage.tsx'), /\/agents/)
})

test('console and network lists render data, empty states and named refusals', async () => {
  const { AdminHealthSummary, HealthChecksList, AgentNetworkList, AdminSessionList } = await import('../src/components/ModuleLists.ts')
  const health = renderToStaticMarkup(createElement(AdminHealthSummary, { health: { api: { status: 'ok', uptime: 42 }, stores: { leads: 3 }, cache: { neural: 1 } } }))
  assert.match(health, /API ok/)
  assert.match(health, /leads: 3/)
  const checks = renderToStaticMarkup(createElement(HealthChecksList, { health: { ok: true, companyId: 'acme', score: 9, checks: { phone: true, hours: false }, suggestions: ['add hours'] } }))
  assert.match(checks, /Score 9 for acme/)
  assert.match(checks, /add hours/)
  const net = renderToStaticMarkup(createElement(AgentNetworkList, { agents: [{ id: 'helix', type: 'account', company: null, status: 'online', capabilities: ['delegate'], description: 'Account Agent' }] }))
  assert.match(net, /Account Agent/)
  assert.match(net, /delegate/)
  const emptyNet = renderToStaticMarkup(createElement(AgentNetworkList, { agents: [] }))
  assert.match(emptyNet, /No agents reported/)
  for (const [List, props, label] of [
    [AdminHealthSummary, { health: null }, 'Operator health could not be loaded'],
    [HealthChecksList, { health: null }, 'Card health could not be loaded'],
    [AgentNetworkList, { agents: [] }, 'Agent network could not be loaded'],
    [AdminSessionList, { sessions: [] }, 'Operator sessions could not be loaded'],
  ]) {
    const html = renderToStaticMarkup(createElement(List, { ...props, errorMessage: 'operator only (HTTP 403)' }))
    assert.match(html, /role="alert"/, label)
    assert.ok(html.includes(label), label)
  }
  // Session metadata renders counts, never message contents.
  const sess = renderToStaticMarkup(createElement(AdminSessionList, { sessions: [{ id: 's1', companyId: 'acme', createdAt: '2026-12-14T00:00:00Z', messages: [{ role: 'user', content: 'secret-prompt' }] }] }))
  assert.match(sess, /1 messages/)
  assert.ok(!sess.includes('secret-prompt'), 'session contents are never rendered in the console')
})

// --- memory/knowledge + tools (second §11 slice) ------------------------------

test('memory: page fetches the tenant memory endpoint; no fake rows', () => {
  const src = read('src/pages/MemoryPage.tsx')
  assert.match(src, /`\/companies\/\$\{companyId\}\/memory`/)
  assert.doesNotMatch(src, /mock|fixture|hardcod/i)
})

test('memory list: renders the registry block and card knowledge refs', async () => {
  const html = renderToStaticMarkup(createElement(MemoryKnowledgeList, {
    memory: { scope: 'private', namespace: 'acme', retention: 'ttl:30d', adapter: 'sqlite', source: 'tenant' },
    knowledge: [{ ref: 'kb:pricing', kind: 'doc', title: 'Pricing', chunks: 7 }],
    cardFound: true,
  }))
  assert.match(html, /private/)
  assert.match(html, /ttl:30d/)
  assert.match(html, /Pricing/)
  assert.match(html, /7 chunks/)
})

test('memory list: unconfigured memory and missing card are named empty states, refused fetch is alert', async () => {
  const empty = renderToStaticMarkup(createElement(MemoryKnowledgeList, { memory: null, knowledge: null, cardFound: false }))
  assert.match(empty, /No memory block is configured/)
  assert.match(empty, /No card found/)
  const refused = renderToStaticMarkup(createElement(MemoryKnowledgeList, { memory: null, knowledge: null, cardFound: false, errorMessage: 'tenant_mismatch' }))
  assert.match(refused, /role="alert"/)
  assert.match(refused, /tenant_mismatch/)
})

test('tools: page fetches the catalogue endpoint; catalogue renders servers, effects, named states', async () => {
  const src = read('src/pages/ToolsPage.tsx')
  assert.match(src, /'\/tools\/catalogue'/)
  const html = renderToStaticMarkup(createElement(ToolCatalogueList, {
    catalogue: {
      source: 'docs/mcp-tool-inventory.md', total: 2, readOnly: 1, consequential: 1,
      servers: [{ name: 'helix-mcp', tools: [
        { name: 'dna_get', purpose: 'Fetch a DNA card', inputKeys: ['card_id'], required: ['card_id'], effect: 'read-only' },
        { name: 'invoke', purpose: 'Submit to gate', inputKeys: ['kind'], required: ['kind'], effect: 'consequential' },
      ] }],
    },
  }))
  assert.match(html, /helix-mcp/)
  assert.match(html, /dna_get/)
  assert.match(html, /read-only/)
  assert.match(html, /consequential/)
  const empty = renderToStaticMarkup(createElement(ToolCatalogueList, { catalogue: null }))
  assert.match(empty, /No tool catalogue reported/)
  const refused = renderToStaticMarkup(createElement(ToolCatalogueList, { catalogue: null, errorMessage: 'tool_inventory_unavailable' }))
  assert.match(refused, /role="alert"/)
  assert.match(refused, /tool_inventory_unavailable/)
})

test('memory + tools routes and nav tabs are registered', () => {
  const app = read('src/App.tsx')
  assert.match(app, /path="memory" element=\{<MemoryPage \/>}/)
  assert.match(app, /path="tools" element=\{<ToolsPage \/>}/)
  const nav = read('src/pages/SettingsLayout.tsx')
  assert.match(nav, /\/settings\/memory/)
  assert.match(nav, /\/settings\/tools/)
})
