/**
 * Memory / knowledge (MASTER section 11) — the selected company's
 * persisted memory state, read live from GET /companies/:id/memory:
 * the registry memory boundary (scope/namespace/retention/adapter) and
 * the card's knowledge refs. Tenant-isolated server-side; a foreign
 * company or an invalid memory block renders the named refusal.
 */
import { useCallback, useEffect, useState } from 'react'
import { get } from '../api'
import { useHelixStore } from '../store'
import { describeSaveFailure, type SaveFailure } from '../lib/saveFailure'
import { SaveErrorNotice } from '../components/SaveErrorNotice'
import { MemoryKnowledgeList, type MemorySectionView, type KnowledgeRefView } from '../components/ModuleLists'

const card: React.CSSProperties = {
  background: 'var(--surface)', borderRadius: 10,
  border: '1px solid var(--line-2)', padding: '1.25rem', marginBottom: '1rem',
}

interface MemoryResponse {
  ok: boolean
  companyId: string
  memory: MemorySectionView | null
  knowledge: KnowledgeRefView[] | null
  cardFound: boolean
}

export function MemoryPage() {
  const currentCompany = useHelixStore((s) => s.currentCompany)
  const companyId = currentCompany?.id ?? null
  const [data, setData] = useState<MemoryResponse | null>(null)
  const [failure, setFailure] = useState<SaveFailure | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!companyId) { setLoading(false); return }
    try {
      setData(await get<MemoryResponse>(`/companies/${companyId}/memory`))
      setFailure(null)
    } catch (err) {
      setFailure(describeSaveFailure(err, 'Memory state'))
    } finally {
      setLoading(false)
    }
  }, [companyId])

  useEffect(() => { void load() }, [load])

  return (
    <div>
      <div className="h1">Memory &amp; knowledge</div>
      <p style={{ color: 'var(--fg-2)', fontSize: '.85rem' }}>
        The selected company&apos;s memory boundary and card knowledge refs,
        as persisted — scope is never defaulted.
      </p>
      {failure && <SaveErrorNotice message={failure.message} hint={failure.hint} onDismiss={() => setFailure(null)} />}
      <div style={card}>
        {!companyId ? (
          <p role="status" style={{ color: 'var(--fg-2)' }}>Select a company from the top bar to see its memory state.</p>
        ) : loading ? <p>Loading memory state…</p> : (
          <MemoryKnowledgeList
            memory={data?.memory ?? null}
            knowledge={data?.knowledge ?? null}
            cardFound={data?.cardFound ?? false}
            errorMessage={failure ? failure.message : null}
          />
        )}
      </div>
    </div>
  )
}
