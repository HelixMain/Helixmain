import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { api, type DirectoryCardSummary } from '../api'
import { Icon } from '../components/Icon'
import { PublicShell } from '../components/PublicShell'

function shortHash(hash: string | undefined): string {
  if (!hash) return '—'
  return `${hash.slice(0, 12)}…`
}

function DirectoryCardTile({ card }: { card: DirectoryCardSummary }) {
  return (
    <Link to={`/cards/${encodeURIComponent(card.card_id)}`} className="card-tile" style={{ textDecoration: 'none', color: 'inherit' }}>
      <article className="glass glass-hover" style={{ padding: 'var(--pad)', display: 'flex', flexDirection: 'column', gap: 10, height: '100%' }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
          <div style={{ minWidth: 0 }}>
            <h2 className="h2" style={{ margin: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {card.name ?? 'Unnamed card'}
            </h2>
            {card.tagline && <div className="sub" style={{ marginTop: 4 }}>{card.tagline}</div>}
          </div>
          <span className="pill pill-ok">approved</span>
        </div>
        <div className="sub mono" style={{ fontSize: '.68rem', lineHeight: 1.6, wordBreak: 'break-all' }}>
          {card.card_id} · v{card.card_version}<br />
          {shortHash(card.card_hash)}
        </div>
        <div style={{ display: 'flex', gap: '.4rem', flexWrap: 'wrap', marginTop: 'auto' }}>
          {card.doors.qr && <span className="pill"><Icon name="qr" size={12} /> QR</span>}
          {card.doors.chat && <span className="pill"><Icon name="spark" size={12} /> Chat</span>}
          {card.doors.call && <span className="pill"><Icon name="mic" size={12} /> Call</span>}
        </div>
      </article>
    </Link>
  )
}

export function DirectoryPage() {
  const [cards, setCards] = useState<DirectoryCardSummary[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  // Public directory concierge (no login). Bounded server-side per IP.
  const [chatOpen, setChatOpen] = useState(false)
  const [chatInput, setChatInput] = useState('')
  const [chatBusy, setChatBusy] = useState(false)
  const [chatError, setChatError] = useState('')
  const [chatTurns, setChatTurns] = useState<Array<{ role: 'you' | 'agent'; text: string }>>([])
  const chatEnd = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    let live = true
    api.directoryList()
      .then((r) => { if (live) { setCards(Array.isArray(r.cards) ? r.cards : []); setError('') } })
      .catch((e) => { if (live) setError(e instanceof Error ? e.message : String(e)) })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [])

  useEffect(() => { chatEnd.current?.scrollIntoView?.({ block: 'nearest' }) }, [chatTurns])

  async function sendChat() {
    const message = chatInput.trim()
    if (!message || chatBusy) return
    setChatInput('')
    setChatError('')
    setChatBusy(true)
    setChatTurns((t) => [...t, { role: 'you', text: message }, { role: 'agent', text: '' }])
    try {
      await api.directoryChat(message, (chunk) => {
        setChatTurns((t) => {
          const copy = [...t]
          const last = copy[copy.length - 1]
          if (last?.role === 'agent') copy[copy.length - 1] = { ...last, text: last.text + chunk }
          return copy
        })
      })
    } catch (e) {
      setChatError(e instanceof Error ? e.message : String(e))
    } finally {
      setChatBusy(false)
    }
  }

  return (
    <PublicShell>
      <section className="glass dir-hero reveal" aria-labelledby="directory-title">
        <div>
          <p className="dir-eyebrow">Owner-approved · signed · read-only</p>
          <h1 id="directory-title">Approved business cards</h1>
          <p className="sub">
            Browse public, owner-approved cards. Every entry is read-only and carries its
            signed hash and version.
          </p>
          <div className="dir-meta" aria-label="Directory guarantees">
            <span className="pill"><Icon name="shield" size={12} /> Public layer only</span>
            <span className="pill"><Icon name="card" size={12} /> Signed card hash</span>
            <span className="pill"><Icon name="bolt" size={12} /> {loading ? 'Loading listings' : `${cards.length} listed`}</span>
          </div>
        </div>
        <Link to="/submit" className="btn btn-primary" style={{ textDecoration: 'none' }}>
          <Icon name="onboard" size={15} /> List your business
        </Link>
      </section>

      {loading && <div className="sub" role="status" style={{ padding: '2rem 0' }}>Loading directory…</div>}
      {!loading && error && (
        <div className="glass" role="alert" style={{ padding: '1.25rem', borderColor: 'rgba(255,122,102,.4)' }}>
          <div style={{ color: 'var(--bad)', fontWeight: 700, marginBottom: 4 }}>Could not load the directory</div>
          <div className="sub">{error}</div>
        </div>
      )}
      {!loading && !error && cards.length === 0 && (
        <div className="glass empty-directory reveal reveal-1" role="status">
          <span className="empty-icon" aria-hidden="true"><Icon name="card" size={26} /></span>
          <h2>No approved cards are listed yet</h2>
          <p>
            Submissions stay private drafts until an internal reviewer approves them and publishes
            a separate listing entry.
          </p>
          <Link to="/submit" className="btn btn-primary" style={{ textDecoration: 'none' }}>
            <Icon name="onboard" size={15} /> Submit a card
          </Link>
        </div>
      )}
      {!loading && !error && cards.length > 0 && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: 16 }}>
          {cards.map((card) => <DirectoryCardTile key={`${card.card_id}@${card.card_version}`} card={card} />)}
        </div>
      )}

      <section className="concierge-bar">
        {!chatOpen ? (
          <button className="btn btn-ghost" onClick={() => setChatOpen(true)}>
            <Icon name="spark" size={14} /> Ask the directory concierge
          </button>
        ) : (
          <div className="glass" style={{ padding: 'var(--pad)', display: 'flex', flexDirection: 'column', gap: 10, flex: '1 1 100%' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10 }}>
              <strong>Directory concierge</strong>
              <button className="btn btn-ghost" onClick={() => setChatOpen(false)} style={{ fontSize: '.75rem' }}>Close</button>
            </div>
            <div className="sub" style={{ fontSize: '.75rem' }}>
              Read-only helper for finding approved businesses. No account needed.
            </div>
            {chatTurns.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 280, overflowY: 'auto' }}>
                {chatTurns.map((turn, i) => (
                  <div key={i} style={{
                    alignSelf: turn.role === 'you' ? 'flex-end' : 'flex-start',
                    maxWidth: '85%', padding: '.55rem .75rem', borderRadius: 12,
                    background: turn.role === 'you' ? 'rgba(255,90,60,.16)' : 'rgba(14,107,122,.26)',
                    border: '1px solid var(--line-2)', fontSize: '.82rem', whiteSpace: 'pre-wrap',
                  }}>
                    {turn.text || (chatBusy && i === chatTurns.length - 1 ? '…' : '')}
                  </div>
                ))}
                <div ref={chatEnd} />
              </div>
            )}
            {chatError && <div role="alert" className="sub" style={{ color: 'var(--bad)' }}>{chatError}</div>}
            <form onSubmit={(e) => { e.preventDefault(); void sendChat() }} style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
              <input
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                maxLength={500}
                placeholder="Find a coffee shop, plumber…"
                aria-label="Message the directory concierge"
                style={{ flex: '1 1 220px', background: 'rgba(4,22,26,.55)', border: '1px solid var(--line-2)', borderRadius: 10, color: 'var(--fg)', padding: '.55rem .75rem', fontSize: '.82rem' }}
              />
              <button className="btn btn-primary" type="submit" disabled={chatBusy || !chatInput.trim()}>
                {chatBusy ? 'Sending…' : 'Send'}
              </button>
            </form>
          </div>
        )}
        <span className="sub">Read-only helper for approved listings. No account needed.</span>
      </section>
    </PublicShell>
  )
}
