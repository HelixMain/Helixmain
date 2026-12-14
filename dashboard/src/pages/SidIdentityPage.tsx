/**
 * SID identity (MASTER section 11) — agent identity bindings for the
 * selected company, read live from GET /companies/:id/agents. A refused
 * fetch shows the server's named reason; an empty list says no binding
 * exists yet (naming the owner-only endpoint that creates one) instead
 * of inventing an identity.
 */
import { useCallback, useEffect, useState } from 'react'
import { get } from '../api'
import { useHelixStore } from '../store'
import { describeSaveFailure, type SaveFailure } from '../lib/saveFailure'
import { SaveErrorNotice } from '../components/SaveErrorNotice'
import { SidBindingList, type SidBindingView } from '../components/ModuleLists'

const card: React.CSSProperties = {
  background: 'var(--surface)', borderRadius: 10,
  border: '1px solid var(--line-2)', padding: '1.25rem', marginBottom: '1rem',
}

export function SidIdentityPage() {
  const currentCompany = useHelixStore((s) => s.currentCompany)
  const currentCard = useHelixStore((s) => s.currentCard)
  const companyId = currentCompany?.id ?? null
  const [bindings, setBindings] = useState<SidBindingView[]>([])
  const [failure, setFailure] = useState<SaveFailure | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!companyId) { setLoading(false); return }
    try {
      const res = await get<{ bindings: SidBindingView[] }>(`/companies/${companyId}/agents`)
      setBindings(res.bindings)
      setFailure(null)
    } catch (err) {
      setFailure(describeSaveFailure(err, 'Identity bindings'))
    } finally {
      setLoading(false)
    }
  }, [companyId])

  useEffect(() => { void load() }, [load])

  return (
    <div>
      <div className="h1">SID identity</div>
      <p style={{ color: 'var(--fg-2)', fontSize: '.85rem' }}>
        Agent identity bindings for the selected company
        {currentCard ? <> — card <strong>{currentCard.id}</strong> v{currentCard.version}</> : null}.
        Bindings pin each agent to a card hash; create and revoke them as the owner.
      </p>
      {failure && <SaveErrorNotice message={failure.message} hint={failure.hint} onDismiss={() => setFailure(null)} />}
      <div style={card}>
        <h2 style={{ marginTop: 0 }}>Agent bindings</h2>
        {!companyId ? (
          <p role="status" style={{ color: 'var(--fg-2)' }}>Select a company from the top bar to see its SID identity bindings.</p>
        ) : loading ? <p>Loading identity bindings…</p> : (
          <SidBindingList bindings={bindings} errorMessage={failure ? failure.message : null} />
        )}
      </div>
    </div>
  )
}
