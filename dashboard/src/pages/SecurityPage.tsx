/**
 * Security — scoped-token state and the audit log (MASTER §11).
 *
 * This screen reads metadata only: token id/prefix, scopes, expiry, rotation
 * and revocation state, and audit entries (actor, decision, reason, route,
 * time). A token VALUE never reaches this page: mint and rotation return it
 * once to the API caller, and this screen deliberately does not keep or show
 * the rotation response's value — it refreshes the list and says a new token
 * was issued. Nothing here touches localStorage; the session cookie is the
 * only credential in play.
 */
import { useCallback, useEffect, useState } from 'react'
import { get, post } from '../api'
import { describeSaveFailure, type SaveFailure } from '../lib/saveFailure'
import { SaveErrorNotice } from '../components/SaveErrorNotice'
import { SecurityTokenList, AuditList, type SecurityTokenView, type AuditEntryView } from '../components/SecurityLists'

type SecurityToken = SecurityTokenView & { tenant: string; createdAt: string; revokedAt: string | null; rotatedTo: string | null }

const card: React.CSSProperties = {
  background: 'var(--surface)', borderRadius: 10,
  border: '1px solid var(--line-2)', padding: '1.25rem', marginBottom: '1rem',
}

export function SecurityPage() {
  const [tokens, setTokens] = useState<SecurityToken[]>([])
  const [audit, setAudit] = useState<AuditEntryView[]>([])
  const [failure, setFailure] = useState<SaveFailure | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    try {
      const t = await get<{ tokens: SecurityToken[] }>('/security/tokens')
      const a = await get<{ entries: AuditEntryView[] }>('/security/audit?limit=50')
      setTokens(t.tokens)
      setAudit(a.entries)
      setFailure(null)
    } catch (err) {
      setFailure(describeSaveFailure(err, '“Security status”'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  async function act(what: string, fn: () => Promise<unknown>, done: string) {
    try {
      await fn()
      setFailure(null)
      setNotice(done)
      await load()
    } catch (err) {
      setFailure(describeSaveFailure(err, what))
    }
  }

  return (
    <div>
      <div className="h1">Security</div>
      <p style={{ color: 'var(--fg-2)', fontSize: '.85rem' }}>
        Scoped access tokens and recent audit entries. Token values are never shown here —
        they are issued once, to the caller that asked for them.
      </p>
      {failure && <SaveErrorNotice message={failure.message} hint={failure.hint} onDismiss={() => setFailure(null)} />}
      {notice && <div role="status" style={{ margin: '.5rem 0', fontSize: '.85rem' }}>{notice}</div>}
      {loading ? <p>Loading security status…</p> : (
        <>
          <div style={card}>
            <h2 style={{ marginTop: 0 }}>Access tokens</h2>
            <SecurityTokenList tokens={tokens} onRotate={(id) => void act('“Rotate token”', () => post(`/security/tokens/${id}/rotate`, { graceSeconds: 3600 }), 'Token rotated. The new token was issued to the requesting caller only and is not shown here.')} onRevoke={(id) => void act('“Revoke token”', () => post(`/security/tokens/${id}/revoke`, {}), 'Token revoked.')} />
          </div>
          <div style={card}>
            <h2 style={{ marginTop: 0 }}>Recent audit entries</h2>
            <AuditList entries={audit} />
          </div>
        </>
      )}
    </div>
  )
}
