/**
 * Developer console (MASTER section 11) — operator diagnostics read from
 * the existing endpoints: GET /admin/health and GET /admin/sessions
 * (operator-only; a non-operator session gets the server's named 403
 * here, shown as-is) plus GET /health/:companyId for the selected
 * company. Payloads carry counts and health booleans only; session
 * message contents are never rendered.
 */
import { useCallback, useEffect, useState } from 'react'
import { get } from '../api'
import { useHelixStore } from '../store'
import { describeSaveFailure, type SaveFailure } from '../lib/saveFailure'
import { AdminHealthSummary, HealthChecksList, AdminSessionList, type AdminHealthView, type CompanyHealthView, type AdminSessionView } from '../components/ModuleLists'

const card: React.CSSProperties = {
  background: 'var(--surface)', borderRadius: 10,
  border: '1px solid var(--line-2)', padding: '1.25rem', marginBottom: '1rem',
}

export function DevConsolePage() {
  const currentCompany = useHelixStore((s) => s.currentCompany)
  const companyId = currentCompany?.id ?? null
  const [adminHealth, setAdminHealth] = useState<AdminHealthView | null>(null)
  const [adminError, setAdminError] = useState<string | null>(null)
  const [sessions, setSessions] = useState<AdminSessionView[]>([])
  const [companyHealth, setCompanyHealth] = useState<CompanyHealthView | null>(null)
  const [companyFailure, setCompanyFailure] = useState<SaveFailure | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    const [h, s] = await Promise.allSettled([
      get<AdminHealthView>('/admin/health'),
      get<{ sessions: AdminSessionView[] }>('/admin/sessions'),
    ])
    if (h.status === 'fulfilled') { setAdminHealth(h.value); setAdminError(null) }
    else setAdminError(describeSaveFailure(h.reason, 'Operator health').message)
    if (s.status === 'fulfilled') setSessions(s.value.sessions)
    if (companyId) {
      try {
        setCompanyHealth(await get<CompanyHealthView>(`/health/${companyId}`))
        setCompanyFailure(null)
      } catch (err) {
        setCompanyFailure(describeSaveFailure(err, 'Card health'))
      }
    }
    setLoading(false)
  }, [companyId])

  useEffect(() => { void load() }, [load])

  return (
    <div>
      <div className="h1">Developer console</div>
      <p style={{ color: 'var(--fg-2)', fontSize: '.85rem' }}>
        Operator diagnostics and card health. Operator cards need an
        operator session; without one they show the server refusal by name.
      </p>
      <div style={card}>
        <h2 style={{ marginTop: 0 }}>API health (operator)</h2>
        {loading ? <p>Loading operator health…</p> : <AdminHealthSummary health={adminHealth} errorMessage={adminError} />}
      </div>
      <div style={card}>
        <h2 style={{ marginTop: 0 }}>Playground sessions (operator, metadata only)</h2>
        {loading ? <p>Loading sessions…</p> : <AdminSessionList sessions={sessions} errorMessage={adminError} />}
      </div>
      <div style={card}>
        <h2 style={{ marginTop: 0 }}>Card health — selected company</h2>
        {!companyId ? (
          <p role="status" style={{ color: 'var(--fg-2)' }}>Select a company from the top bar to see its card health checks.</p>
        ) : loading ? <p>Loading card health…</p> : (
          <HealthChecksList health={companyHealth} errorMessage={companyFailure ? companyFailure.message : null} />
        )}
      </div>
    </div>
  )
}
