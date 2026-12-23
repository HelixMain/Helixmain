import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, type DirectoryReviewQueue, type DirectorySubmission } from '../api'
import { Icon } from '../components/Icon'
import { PublicShell } from '../components/PublicShell'

/**
 * Internal review queue. There is NO user-facing login here: the server
 * requires an existing internal owner/operator credential or session cookie
 * on every review/listing endpoint. Anonymous visitors get an "internal only"
 * refusal and no write controls do anything.
 */
export function ReviewPage() {
  const [queue, setQueue] = useState<DirectoryReviewQueue | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState('')
  const [reasons, setReasons] = useState<Record<string, string>>({})
  const [demoteReasons, setDemoteReasons] = useState<Record<string, string>>({})

  async function refresh() {
    setLoading(true)
    try {
      const q = await api.directoryReviewQueue()
      setQueue(q)
      setError('')
    } catch (e) {
      setQueue(null)
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void refresh() }, [])

  async function act(label: string, fn: () => Promise<unknown>) {
    setBusy(label); setNotice(''); setError('')
    try {
      await fn()
      await refresh()
      setNotice('Action recorded. Approval and listing are separate; listed cards are not auto-removed.')
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy('')
    }
  }

  async function approve(s: DirectorySubmission) {
    await act(`approve:${s.submission_id}`, () => api.directoryApprove(s.submission_id))
  }

  async function reject(s: DirectorySubmission) {
    const reason = (reasons[s.submission_id] ?? '').trim()
    if (!reason) { setError('A rejection reason is required.'); return }
    await act(`reject:${s.submission_id}`, () => api.directoryReject(s.submission_id, reason))
  }

  async function publish(s: DirectorySubmission) {
    await act(`publish:${s.submission_id}`, () => api.directoryPublishListing(s.submission_id))
  }

  async function demote(listingId: string) {
    await act(`demote:${listingId}`, () => api.directoryDemote({
      listing_id: listingId,
      reason: (demoteReasons[listingId] ?? '').trim() || undefined,
    }))
  }

  function listingFor(s: DirectorySubmission) {
    return queue?.listings.find((l) =>
      l.card_id === s.card.id &&
      Number(l.card_version) === Number(s.card.version) &&
      l.card_hash === s.card.hash)
  }

  const submissions = queue?.submissions ?? []

  return (
    <PublicShell>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end', gap: 12, flexWrap: 'wrap', marginBottom: 16 }}>
        <div>
          <h1 className="h1" style={{ margin: 0 }}>Directory review</h1>
          <p className="sub" style={{ margin: '6px 0 0', fontSize: '.8rem' }}>
            Internal owner/operator action. Drafts are untrusted; approve does not publish.
          </p>
        </div>
        <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
          <Link to="/" className="btn btn-ghost" style={{ textDecoration: 'none' }}>Public directory</Link>
          <Link to="/owner" className="btn btn-ghost" style={{ textDecoration: 'none' }}>Owner dashboard</Link>
          <button className="btn" onClick={() => { void refresh() }} disabled={loading}>Refresh</button>
        </div>
      </div>

      {notice && <div role="status" className="pill pill-ok" style={{ marginBottom: 12 }}>{notice}</div>}
      {error && (
        <div role="alert" className="glass" style={{ padding: '1rem 1.2rem', marginBottom: 14, borderColor: 'rgba(248,113,113,.35)' }}>
          <div style={{ color: 'var(--bad)', fontWeight: 700, marginBottom: 4 }}>Review action unavailable</div>
          <div className="sub" style={{ fontSize: '.78rem', wordBreak: 'break-word' }}>{error}</div>
          {!queue && <div className="sub" style={{ marginTop: 8, fontSize: '.74rem' }}>
            This queue requires internal owner or operator authority already held server-side.
          </div>}
        </div>
      )}

      {loading && !queue && <div className="sub" style={{ padding: '2rem 0' }}>Loading queue…</div>}

      {queue && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
          <section>
            <h2 className="h2" style={{ marginBottom: 10 }}>Submissions ({submissions.length})</h2>
            {submissions.length === 0 && <div className="glass" style={{ padding: '1.1rem' }}>
              <div className="sub">No submissions in the queue.</div>
            </div>}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {submissions.map((s) => {
                const listing = listingFor(s)
                return (
                  <article key={s.submission_id} className="glass" style={{ padding: '1rem 1.1rem', display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                      <div>
                        <strong>{s.card?.identity?.name ?? 'Unnamed card'}</strong>
                        <span className="sub" style={{ marginLeft: 8, fontSize: '.72rem' }}>
                          {s.card?.id} · v{s.card?.version}
                        </span>
                      </div>
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <span className={`pill ${s.state === 'approved' ? 'pill-ok' : s.state === 'rejected' ? 'pill-bad' : 'pill-warn'}`}>{s.state}</span>
                        {listing && <span className="pill pill-ok">listed</span>}
                        {s.state === 'approved' && !listing && <span className="pill">not listed</span>}
                      </div>
                    </div>
                    <div className="sub mono" style={{ fontSize: '.65rem', wordBreak: 'break-all', lineHeight: 1.6 }}>
                      {s.submission_id} · submitted {s.submitted_at}<br />
                      card_hash {String(s.card?.hash ?? '')}<br />
                      doors {JSON.stringify(s.doors ?? {})}
                    </div>
                    {s.decision && (
                      <div className="sub" style={{ fontSize: '.76rem' }}>
                        Decision: {s.decision.reason ?? 'approved (reason null)'} · by {s.decision.by} · {s.decision.at}
                      </div>
                    )}
                    {s.state === 'draft' && (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 4 }}>
                        <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
                          <button className="btn btn-primary" disabled={!!busy} onClick={() => { void approve(s) }}>
                            <Icon name="check" size={14} /> {busy === `approve:${s.submission_id}` ? 'Approving…' : 'Approve'}
                          </button>
                        </div>
                        <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
                          <input
                            aria-label={`Rejection reason for ${s.card?.id}`}
                            placeholder="Rejection reason (required)"
                            value={reasons[s.submission_id] ?? ''}
                            onChange={(e) => setReasons((r) => ({ ...r, [s.submission_id]: e.target.value }))}
                            style={{ flex: '1 1 220px', background: 'rgba(0,0,0,.25)', border: '1px solid var(--line-2)', borderRadius: 8, color: 'var(--fg)', padding: '.5rem .65rem', fontSize: '.8rem' }}
                          />
                          <button className="btn" disabled={!!busy} onClick={() => { void reject(s) }}>
                            {busy === `reject:${s.submission_id}` ? 'Rejecting…' : 'Reject'}
                          </button>
                        </div>
                      </div>
                    )}
                    {s.state === 'approved' && !listing && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', marginTop: 4 }}>
                        <button className="btn btn-primary" disabled={!!busy} onClick={() => { void publish(s) }}>
                          <Icon name="globe" size={14} /> {busy === `publish:${s.submission_id}` ? 'Publishing listing…' : 'Publish listing'}
                        </button>
                        <span className="sub" style={{ fontSize: '.72rem' }}>Separate internal action — makes the card publicly readable.</span>
                      </div>
                    )}
                  </article>
                )
              })}
            </div>
          </section>

          <section>
            <h2 className="h2" style={{ marginBottom: 10 }}>Active listings ({queue.listings.length})</h2>
            {queue.listings.length === 0 && <div className="glass" style={{ padding: '1.1rem' }}>
              <div className="sub">No active listings.</div>
            </div>}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              {queue.listings.map((l) => (
                <article key={l.listing_id} className="glass" style={{ padding: '1rem 1.1rem', display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                    <div>
                      <strong>{l.card_id}</strong>
                      <span className="sub" style={{ marginLeft: 8, fontSize: '.72rem' }}>v{l.card_version} · {l.listing_id}</span>
                    </div>
                    <Link to={`/cards/${encodeURIComponent(l.card_id)}`} className="btn btn-ghost" style={{ textDecoration: 'none', fontSize: '.76rem' }}>
                      View public card
                    </Link>
                  </div>
                  <div className="sub mono" style={{ fontSize: '.65rem', wordBreak: 'break-all', lineHeight: 1.6 }}>
                    card_hash {l.card_hash}<br />
                    listed_at {l.listed_at}<br />
                    bundle {l.public_bundle?.uri}
                  </div>
                  <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
                    <input
                      aria-label={`Demotion reason for ${l.listing_id}`}
                      placeholder="Demotion reason (optional)"
                      value={demoteReasons[l.listing_id] ?? ''}
                      onChange={(e) => setDemoteReasons((r) => ({ ...r, [l.listing_id]: e.target.value }))}
                      style={{ flex: '1 1 200px', background: 'rgba(0,0,0,.25)', border: '1px solid var(--line-2)', borderRadius: 8, color: 'var(--fg)', padding: '.5rem .65rem', fontSize: '.8rem' }}
                    />
                    <button className="btn" disabled={!!busy} onClick={() => { void demote(l.listing_id) }}>
                      {busy === `demote:${l.listing_id}` ? 'Demoting…' : 'Demote now'}
                    </button>
                  </div>
                </article>
              ))}
            </div>
          </section>

          <section>
            <details className="panel" style={{ padding: '.85rem 1.1rem' }}>
              <summary className="sub" style={{ cursor: 'pointer', fontSize: '.78rem' }}>
                Receipt chain ({queue.receipts.length}) · {queue.verified_receipts.filter((r) => r.ok).length} verified
              </summary>
              <pre className="mono" style={{ fontSize: '.68rem', overflowX: 'auto', lineHeight: 1.5 }}>
                {JSON.stringify(queue.receipts, null, 2)}
              </pre>
            </details>
          </section>
        </div>
      )}
    </PublicShell>
  )
}
