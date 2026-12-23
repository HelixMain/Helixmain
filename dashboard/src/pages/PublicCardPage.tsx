import { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import QRCode from 'qrcode'
import { api, type PublicDirectoryCard } from '../api'
import { Icon } from '../components/Icon'
import { PublicShell } from '../components/PublicShell'

function useQr(text: string | undefined): string {
  const [url, setUrl] = useState('')
  useEffect(() => {
    let live = true
    if (!text) { setUrl(''); return }
    QRCode.toDataURL(text, { margin: 1, width: 220, color: { dark: '#0b0d16', light: '#e6e8ea' } })
      .then((u) => { if (live) setUrl(u) })
      .catch(() => { if (live) setUrl('') })
    return () => { live = false }
  }, [text])
  return url
}

function kvRows(view: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(view ?? {}).filter(([, value]) => value !== undefined)
}

function Scalar({ value }: { value: unknown }) {
  if (value === null) return <span className="sub">Not provided</span>
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return <>{String(value)}</>
  return <code className="mono" style={{ fontSize: '.74rem' }}>{JSON.stringify(value)}</code>
}

function PublicValue({ value }: { value: unknown }) {
  if (value === undefined) return null
  if (value === null || typeof value !== 'object') return <Scalar value={value} />
  if (Array.isArray(value)) {
    if (value.length === 0) return <div className="sub">None</div>
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        {value.map((item, i) => (
          <div key={i} className="panel" style={{ padding: '.55rem .7rem', fontSize: '.82rem' }}>
            {item && typeof item === 'object' && !Array.isArray(item) ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                {kvRows(item as Record<string, unknown>).map(([k, v]) => (
                  <div key={k} style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap' }}>
                    <span className="sub" style={{ minWidth: 86 }}>{k}</span>
                    <span><PublicValue value={v} /></span>
                  </div>
                ))}
              </div>
            ) : <PublicValue value={item} />}
          </div>
        ))}
      </div>
    )
  }
  const entries = kvRows(value as Record<string, unknown>)
  if (entries.length === 0) return <div className="sub">None</div>
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {entries.map(([k, v]) => (
        <div key={k} style={{ display: 'flex', gap: '.55rem', flexWrap: 'wrap', alignItems: 'flex-start' }}>
          <span className="sub" style={{ minWidth: 86 }}>{k}</span>
          <span style={{ fontSize: '.84rem', flex: 1, minWidth: 0 }}><PublicValue value={v} /></span>
        </div>
      ))}
    </div>
  )
}

export function PublicCardPage() {
  const { id = '' } = useParams<{ id: string }>()
  const [card, setCard] = useState<PublicDirectoryCard | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const qrUrl = useQr(card?.doors.qr)

  useEffect(() => {
    let live = true
    setLoading(true); setError('');
    api.directoryCard(id)
      .then((c) => { if (live) setCard(c) })
      .catch((e) => { if (live) { setCard(null); setError(e instanceof Error ? e.message : String(e)) } })
      .finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [id])

  const identity = (card?.public_view?.identity ?? {}) as Record<string, unknown>
  const viewEntries = kvRows(card?.public_view ?? {}).filter(([k]) => k !== 'identity')
  const doors = card?.doors ?? {}

  return (
    <PublicShell>
      <div style={{ marginBottom: 12 }}>
        <Link to="/" className="sub" style={{ textDecoration: 'none' }}>← Back to directory</Link>
      </div>

      {loading && <div className="sub" style={{ padding: '2rem 0' }}>Loading card…</div>}
      {!loading && (error || !card) && (
        <div className="glass" role="alert" style={{ padding: '1.5rem', textAlign: 'center' }}>
          <div style={{ fontWeight: 700, marginBottom: 6 }}>Card not available</div>
          <div className="sub" style={{ marginBottom: 14 }}>
            Only approved and currently listed cards are visible in the public directory.
          </div>
          <Link to="/" className="btn btn-ghost" style={{ textDecoration: 'none' }}>Return to directory</Link>
        </div>
      )}
      {!loading && card && (
        <div className="reveal" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="panel" style={{ padding: '1.2rem 1.35rem' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', alignItems: 'flex-start' }}>
              <div style={{ minWidth: 0 }}>
                <h1 className="h1" style={{ margin: 0 }}>{card.name ?? 'Unnamed card'}</h1>
                {card.tagline && <div className="sub" style={{ marginTop: 6, fontSize: '.88rem' }}>{card.tagline}</div>}
              </div>
              <span className="pill pill-ok">approved · listed</span>
            </div>
            <div className="sub mono" style={{ marginTop: 12, fontSize: '.68rem', lineHeight: 1.75, wordBreak: 'break-all' }}>
              card_id {card.card_id} · version {card.card_version}<br />
              card_hash {card.card_hash}<br />
              acting_hash {card.acting_hash}<br />
              view_hash {card.view_hash}<br />
              listed_at {card.listed_at}
            </div>
          </div>

          <div className="bento" style={{ alignItems: 'start' }}>
            <div style={{ gridColumn: 'span 8', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <section className="panel" style={{ padding: '1rem 1.2rem' }}>
                <div className="h2" style={{ marginBottom: 10 }}>Public card</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                  {kvRows(identity).map(([k, v]) => (
                    <div key={k} style={{ display: 'flex', gap: '.55rem', flexWrap: 'wrap' }}>
                      <span className="sub" style={{ minWidth: 86 }}>{k}</span>
                      <span style={{ fontSize: '.86rem' }}><PublicValue value={v} /></span>
                    </div>
                  ))}
                </div>
                {viewEntries.map(([k, v]) => (
                  <div key={k} style={{ marginTop: 14 }}>
                    <div className="sub" style={{ textTransform: 'uppercase', letterSpacing: '.07em', fontSize: '.66rem', fontWeight: 650, marginBottom: 7 }}>
                      {k}
                    </div>
                    <PublicValue value={v} />
                  </div>
                ))}
              </section>
              <details className="panel" style={{ padding: '.85rem 1.2rem' }}>
                <summary className="sub" style={{ cursor: 'pointer', fontSize: '.78rem' }}>Signed public view (exact JSON)</summary>
                <pre className="mono" style={{ fontSize: '.7rem', overflowX: 'auto', lineHeight: 1.5 }}>
                  {JSON.stringify(card.public_view, null, 2)}
                </pre>
              </details>
            </div>

            <aside style={{ gridColumn: 'span 4', display: 'flex', flexDirection: 'column', gap: 14 }}>
              <section className="panel" style={{ padding: '1rem', display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div className="h2">Doors</div>
                {doors.qr && (
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
                    {qrUrl
                      ? <img src={qrUrl} alt="Card QR door" width={176} height={176} style={{ borderRadius: 10, background: '#fff', padding: 5 }} />
                      : <div className="sub">QR unavailable</div>}
                    <a className="btn btn-primary" href={doors.qr} target="_blank" rel="noreferrer" style={{ textDecoration: 'none', width: '100%', justifyContent: 'center' }}>
                      <Icon name="qr" size={14} /> Open card door
                    </a>
                    <div className="sub mono" style={{ fontSize: '.62rem', wordBreak: 'break-all', textAlign: 'center' }}>{doors.qr}</div>
                  </div>
                )}
                {doors.chat && (
                  <a className="btn" href={doors.chat} target="_blank" rel="noreferrer" style={{ textDecoration: 'none', justifyContent: 'center' }}>
                    <Icon name="spark" size={14} /> Chat door
                  </a>
                )}
                {doors.call && (
                  <a className="btn" href={doors.call} style={{ textDecoration: 'none', justifyContent: 'center' }}>
                    <Icon name="mic" size={14} /> Call door
                  </a>
                )}
                {!doors.qr && !doors.chat && !doors.call && <div className="sub">No doors published for this card.</div>}
              </section>

              <section className="panel" style={{ padding: '1rem' }}>
                <div className="h2" style={{ marginBottom: 8 }}>Verification</div>
                <div className="sub" style={{ fontSize: '.74rem', lineHeight: 1.6, marginBottom: 8 }}>
                  Public bundle {card.public_bundle.format}
                </div>
                <div className="sub mono" style={{ fontSize: '.62rem', wordBreak: 'break-all', lineHeight: 1.6 }}>
                  {card.public_bundle.hash}
                </div>
                <a className="btn btn-ghost" href={card.public_bundle.uri} target="_blank" rel="noreferrer"
                  style={{ textDecoration: 'none', marginTop: 8, fontSize: '.75rem' }}>
                  Open signed bundle ↗
                </a>
              </section>
            </aside>
          </div>
        </div>
      )}
    </PublicShell>
  )
}
