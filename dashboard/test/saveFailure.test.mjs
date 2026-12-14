/**
 * A failed save must be visible, and must never look like a success.
 *
 * Two halves, because the audit's gap had two halves. The first is the sentence the
 * owner reads: it must say the change did not happen, carry the server's own reason,
 * and not claim "saved" for any non-2xx. The second is that the notice is really
 * rendered, so a future refactor cannot quietly drop it back to a console line.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describeSaveFailure, isSavedStatus } from '../src/lib/saveFailure.ts'
import { SaveErrorNotice } from '../src/components/SaveErrorNotice.ts'

const DASHBOARD = join(dirname(fileURLToPath(import.meta.url)), '..')

const apiError = (status, body) => Object.assign(new Error(String(body?.error ?? status)), { status, body })

test('a refused save says it was not saved, and quotes the server', () => {
  const f = describeSaveFailure(apiError(400, { error: 'patch object required' }), '“Name”')
  assert.match(f.message, /not saved|refused/)
  assert.match(f.message, /patch object required/, 'the server reason is the useful part')
  assert.equal(f.nothingWritten, true)
  assert.ok(!/saved[.!]?$/.test(f.message), `refusal must not read as success: ${f.message}`)
})

test('every failure status is a failure, none is a success', () => {
  for (const status of [400, 401, 403, 404, 409, 422, 500, 502, 503]) {
    const f = describeSaveFailure(apiError(status, {}), '“Price”')
    assert.ok(/not saved|refused|failed/.test(f.message), `${status}: ${f.message}`)
    assert.match(f.message, new RegExp(String(status) + '|not saved|refused'), `${status}: ${f.message}`)
    assert.equal(isSavedStatus(status), false, `${status} must not count as saved`)
  }
  for (const status of [200, 201, 202, 204]) assert.equal(isSavedStatus(status), true)
})

test('a conflict says the card moved, and names the reload', () => {
  const f = describeSaveFailure(apiError(409, { error: 'proposal is applied' }), '“Hours”')
  assert.match(f.message, /changed underneath/)
  assert.match(f.hint ?? '', /reload|Reload/)
  assert.match(f.hint ?? '', /applied/)
})

test('a request that never arrived does not claim the save failed outright', () => {
  const f = describeSaveFailure(new TypeError('Failed to fetch'), '“Name”')
  assert.match(f.message, /could not be sent/)
  assert.equal(f.nothingWritten, false, 'we do not know, so we do not say')
  assert.match(f.hint ?? '', /reload|connection/i)
})

test('the notice renders the failure where a person can see it', () => {
  const f = describeSaveFailure(apiError(500, { error: 'boom' }), '“Name”')
  const html = renderToStaticMarkup(createElement(SaveErrorNotice, { message: f.message, hint: f.hint }))
  assert.match(html, /role="alert"/)
  assert.ok(html.includes(f.message), 'the message must be in the markup, not only in props')
  assert.match(html, /HTTP 500/)
})

test('the Cards tab shows the notice and no longer swallows the failure', () => {
  const src = readFileSync(join(DASHBOARD, 'src/pages/card/CardTab.tsx'), 'utf8')
  assert.match(src, /SaveErrorNotice/, 'the row must render the notice')
  assert.match(src, /describeSaveFailure/, 'the row must describe the failure, not log it')
  assert.ok(
    !/console\.warn\('\[CardTab\] save failed/.test(src),
    'a console-only failure path is exactly the bug this slice closes',
  )
  // The editor stays open on failure: the value the owner typed is still there.
  assert.match(src, /setFailure\(describeSaveFailure/)
  assert.ok(!/catch[\s\S]{0,80}setEditing\(false\)/.test(src), 'a failed save must not close the editor')
})
