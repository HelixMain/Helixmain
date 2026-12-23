import { useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api'
import { Icon } from '../components/Icon'
import { PublicShell } from '../components/PublicShell'

function splitLines(value: string): string[] {
  return value.split('\n').map((line) => line.trim()).filter(Boolean)
}

/**
 * Public submit-card form, no login. Posts `{ card, doors? }`; the server wraps
 * it as an untrusted `draft` with `decision: null` and never lists it. An
 * internal reviewer must approve AND separately publish a listing.
 */
export function SubmitCardPage() {
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [tagline, setTagline] = useState('')
  const [website, setWebsite] = useState('')
  const [phone, setPhone] = useState('')
  const [hours, setHours] = useState('')
  const [offerings, setOfferings] = useState('')
  const [qr, setQr] = useState('')
  const [chat, setChat] = useState('')
  const [call, setCall] = useState('')
  // Honeypot: humans never see or fill this. Bots that do get a silent discard.
  const [honeypot, setHoneypot] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState<{ submission_id: string; submitted_at: string } | null>(null)
  const [touched, setTouched] = useState(false)

  function buildPayload(): Record<string, unknown> | null {
    const cardId = id.trim()
    const businessName = name.trim()
    if (!/^dna_[A-Za-z0-9._-]+$/.test(cardId)) {
      setError('Card id must look like dna_<id> (letters, numbers, dot, dash, underscore).')
      return null
    }
    if (!businessName) {
      setError('Business name is required.')
      return null
    }
    const identity: Record<string, unknown> = { name: businessName }
    if (tagline.trim()) identity.tagline = tagline.trim()
    if (website.trim()) identity.website = website.trim()
    if (phone.trim()) identity.phone = phone.trim()

    const card: Record<string, unknown> = {
      id: cardId,
      version: 1,
      status: 'draft',
      identity,
    }
    if (hours.trim()) card.operations = { hours: hours.trim() }
    const items = splitLines(offerings).map((line) => {
      const [itemName, ...rest] = line.split('|').map((part) => part.trim())
      const item: Record<string, unknown> = { name: itemName }
      const detail = rest.join(' | ').trim()
      if (detail) item.description = detail
      return item
    })
    if (items.length > 0) card.offerings = items

    const doors: Record<string, string> = {}
    if (qr.trim()) doors.qr = qr.trim()
    if (chat.trim()) doors.chat = chat.trim()
    if (call.trim()) doors.call = call.trim()

    const payload: Record<string, unknown> = { card }
    if (Object.keys(doors).length > 0) payload.doors = doors
    if (honeypot.trim()) payload.website_url = honeypot
    return payload
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    setTouched(true)
    setError('')
    setDone(null)
    const payload = buildPayload()
    if (!payload) return
    setBusy(true)
    try {
      const res = await api.directorySubmit(payload)
      if (res.trusted === false && res.state === 'draft' && res.listed === false) {
        setDone({ submission_id: res.submission_id, submitted_at: res.submitted_at })
      } else {
        setError('Unexpected response from the intake endpoint.')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  function reset() {
    setId(''); setName(''); setTagline(''); setWebsite(''); setPhone(''); setHours('')
    setOfferings(''); setQr(''); setChat(''); setCall(''); setHoneypot('')
    setTouched(false); setError(''); setDone(null)
  }

  const field: React.CSSProperties = {
    width: '100%', background: 'rgba(0,0,0,.25)', border: '1px solid var(--line-2)',
    borderRadius: 9, color: 'var(--fg)', padding: '.55rem .7rem', fontSize: '.86rem',
  }
  const label: React.CSSProperties = {
    display: 'block', fontSize: '.74rem', color: 'var(--fg-2)', fontWeight: 600, marginBottom: 5,
  }

  return (
    <PublicShell>
      <div style={{ maxWidth: 720, margin: '0 auto' }}>
        <div style={{ marginBottom: 12 }}>
          <Link to="/" className="sub" style={{ textDecoration: 'none' }}>← Back to directory</Link>
        </div>
        <div className="glass reveal" style={{ padding: '1.4rem 1.5rem' }}>
          <h1 className="h1" style={{ margin: 0 }}>Submit a card</h1>
          <p className="sub" style={{ margin: '8px 0 18px', fontSize: '.84rem', lineHeight: 1.55 }}>
            No account required. Your submission is stored as an <strong>untrusted draft</strong> and
            is <strong>not listed</strong>. An internal reviewer must approve it, then separately
            publish the listing.
          </p>

          {done ? (
            <div role="status" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="pill pill-ok" style={{ alignSelf: 'flex-start' }}><Icon name="check" size={13} /> Draft received</div>
              <div style={{ fontSize: '.88rem', lineHeight: 1.6 }}>
                Submission <span className="mono">{done.submission_id}</span> was stored as
                <strong> state: draft</strong>, decision: null, listed: false, trusted: false.
              </div>
              <div className="sub mono" style={{ fontSize: '.7rem' }}>submitted_at {done.submitted_at}</div>
              <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', marginTop: 4 }}>
                <button className="btn btn-primary" onClick={reset}>Submit another card</button>
                <Link to="/" className="btn btn-ghost" style={{ textDecoration: 'none' }}>Back to directory</Link>
              </div>
            </div>
          ) : (
            <form onSubmit={(e) => { void submit(e) }} noValidate style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ position: 'absolute', left: '-10000px', width: 1, height: 1, overflow: 'hidden' }} aria-hidden="true">
                <label htmlFor="website_url">Website URL (leave blank)</label>
                <input id="website_url" name="website_url" tabIndex={-1} autoComplete="off"
                  value={honeypot} onChange={(e) => setHoneypot(e.target.value)} />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
                <div>
                  <label style={label} htmlFor="card-id">Card id</label>
                  <input id="card-id" name="card_id" style={field} value={id}
                    onChange={(e) => setId(e.target.value)} placeholder="dna_mybusiness" />
                </div>
                <div>
                  <label style={label} htmlFor="business-name">Business name</label>
                  <input id="business-name" name="name" style={field} value={name}
                    onChange={(e) => setName(e.target.value)} placeholder="Example Cafe" />
                </div>
              </div>

              <div>
                <label style={label} htmlFor="tagline">Tagline (optional)</label>
                <input id="tagline" name="tagline" style={field} value={tagline}
                  onChange={(e) => setTagline(e.target.value)} placeholder="Neighbourhood coffee and toast" />
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
                <div>
                  <label style={label} htmlFor="website">Website (optional)</label>
                  <input id="website" name="website" style={field} value={website}
                    onChange={(e) => setWebsite(e.target.value)} placeholder="https://…" />
                </div>
                <div>
                  <label style={label} htmlFor="phone">Phone (optional)</label>
                  <input id="phone" name="phone" style={field} value={phone}
                    onChange={(e) => setPhone(e.target.value)} placeholder="+1…" />
                </div>
              </div>

              <div>
                <label style={label} htmlFor="hours">Hours (optional)</label>
                <input id="hours" name="hours" style={field} value={hours}
                  onChange={(e) => setHours(e.target.value)} placeholder="Mon–Fri 07:00–15:00" />
              </div>

              <div>
                <label style={label} htmlFor="offerings">Offerings (optional, one per line: Name | description)</label>
                <textarea id="offerings" name="offerings" rows={3} style={field} value={offerings}
                  onChange={(e) => setOfferings(e.target.value)} placeholder="Filter coffee | House roast" />
              </div>

              <fieldset style={{ border: '1px solid var(--line)', borderRadius: 10, padding: '10px 12px', margin: 0 }}>
                <legend className="sub" style={{ fontSize: '.72rem', padding: '0 5px' }}>Doors (optional; leave blank for server defaults)</legend>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <div>
                    <label style={label} htmlFor="qr-door">QR door URL</label>
                    <input id="qr-door" name="qr" style={field} value={qr} onChange={(e) => setQr(e.target.value)}
                      placeholder="https://<host>/cards/<card_id>?v=<version>&h=<card_hash>" />
                  </div>
                  <div>
                    <label style={label} htmlFor="chat-door">Chat door URL (optional)</label>
                    <input id="chat-door" name="chat" style={field} value={chat} onChange={(e) => setChat(e.target.value)}
                      placeholder="https://…" />
                  </div>
                  <div>
                    <label style={label} htmlFor="call-door">Call door URL (optional)</label>
                    <input id="call-door" name="call" style={field} value={call} onChange={(e) => setCall(e.target.value)}
                      placeholder="tel:+… or https://…" />
                  </div>
                </div>
              </fieldset>

              {touched && error && (
                <div role="alert" style={{
                  background: 'rgba(248,113,113,.10)', border: '1px solid rgba(248,113,113,.35)',
                  borderRadius: 10, padding: '.65rem .8rem', fontSize: '.8rem', color: 'var(--fg-2)',
                }}>{error}</div>
              )}

              <div style={{ display: 'flex', gap: '.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
                <button className="btn btn-primary" type="submit" disabled={busy}>
                  <Icon name="onboard" size={15} /> {busy ? 'Submitting…' : 'Submit draft'}
                </button>
                <span className="sub" style={{ fontSize: '.72rem' }}>Draft only — never auto-published.</span>
              </div>
            </form>
          )}
        </div>
      </div>
    </PublicShell>
  )
}
