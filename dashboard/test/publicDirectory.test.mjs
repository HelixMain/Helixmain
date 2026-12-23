/**
 * Public directory + submit-card review UX guards (public-directory-0.2).
 * Proves: no AuthGate/passkey/API-key login gate wraps the app; public views
 * call anonymous directory endpoints; submit uses honeypot and never claims
 * listing; review publishes only through a separate internal action; no
 * hardcoded old host/addresses remain in source.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DASHBOARD = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(DASHBOARD, rel), 'utf8')
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)])
}

test('no AuthGate/passkey/API-key login gate wraps the dashboard app', () => {
  const main = read('src/main.tsx')
  assert.ok(!/AuthGate/.test(main), 'main must not render AuthGate')
  assert.match(main, /<BrowserRouter/)
  assert.match(main, /<App\s*\/>/)
  assert.ok(!/unlock|passkey|api key/i.test(main))
  const app = read('src/App.tsx')
  assert.match(app, /<Route index\s+element=\{<DirectoryPage\s*\/>\}\s*\/>/)
  assert.match(app, /<Route path="directory"\s+element=\{<DirectoryPage\s*\/>\}\s*\/>/)
  assert.match(app, /<Route path="cards\/:id"\s+element=\{<PublicCardPage\s*\/>}/)
  assert.match(app, /<Route path="submit"\s+element=\{<SubmitCardPage\s*\/>}/)
  assert.match(app, /<Route path="review"\s+element=\{<ReviewPage\s*\/>}/)
})

test('public directory calls anonymous approved-only endpoints and exposes no write controls', () => {
  const dir = read('src/pages/DirectoryPage.tsx')
  assert.match(dir, /api\.directoryList\(\)/)
  assert.ok(!/authFetch|localStorage|sessionStorage|api[_-]?key/i.test(dir))
  assert.ok(!/Edit Card|Save changes|Approve<|Publish listing/i.test(dir), 'public directory is read-only')
  const card = read('src/pages/PublicCardPage.tsx')
  assert.match(card, /api\.directoryCard\(id\)/)
  assert.match(card, /card_hash/)
  assert.match(card, /card_version/)
  assert.match(card, /view_hash/)
  assert.match(card, /doors\.qr/)
  assert.match(card, /doors\.chat/)
  assert.match(card, /doors\.call/)
  assert.ok(!/Edit Card|Save changes|Delete|authFetch/.test(card), 'public card page is read-only')
})

test('submit form posts draft intake with honeypot and never claims it is listed', () => {
  const submit = read('src/pages/SubmitCardPage.tsx')
  assert.match(submit, /api\.directorySubmit\(payload\)/)
  assert.match(submit, /website_url/)
  assert.match(submit, /untrusted draft/)
  assert.match(submit, /not listed/)
  assert.ok(!/authFetch|localStorage|sessionStorage/.test(submit))
  assert.match(submit, /Submit a card/)
  assert.match(submit, /id="website_url" name="website_url"/)
  assert.match(submit, /Submit draft/)
  assert.ok(!/passkey|API key|Sign in|Unlock/i.test(submit))
})

test('review page keeps approval and listing separate and has no login UI', () => {
  const review = read('src/pages/ReviewPage.tsx')
  assert.match(review, /api\.directoryReviewQueue\(\)/)
  assert.match(review, /api\.directoryApprove\(/)
  assert.match(review, /api\.directoryReject\(/)
  assert.match(review, /api\.directoryPublishListing\(/)
  assert.match(review, /api\.directoryDemote\(/)
  assert.ok(!/passkey|Unlock|API key|type="password"/i.test(review), 'review page has no login ritual')
  assert.match(review, /Separate internal action/)
})

test('no hardcoded old domain, relay, or stale call/chat QR links remain in dashboard source', () => {
  const files = walk(join(DASHBOARD, 'src')).filter((f) => /\.(ts|tsx)$/.test(f))
  for (const file of files) {
    const src = readFileSync(file, 'utf8')
    assert.ok(!/helixmain\.duckdns\.org/.test(src), `${file} hardcodes the old dashboard host`)
    assert.ok(!/https?:\/\/localhost:9100|https?:\/\/localhost:3101/.test(src), `${file} hardcodes a local backend address`)
    assert.ok(!/\/call\/\$\{id\}/.test(src), `${file} keeps the stale call QR target`)
    assert.ok(!/(localStorage|sessionStorage)\s*\.\s*(setItem|getItem|removeItem)/.test(src), `${file} uses web storage`)
  }
  const shell = read('src/components/PublicShell.tsx')
  assert.match(shell, /Public directory/)
  assert.ok(!/passkey|API key|Sign in|Unlock|localStorage/i.test(shell))
})
