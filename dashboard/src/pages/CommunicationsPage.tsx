/**
 * Communications (MASTER section 11) — channel grants for the selected
 * company, read live from GET /channels/:companyId (derived server-side
 * from the card's operations.channels). Sends stay approval-gated in the
 * hold queue; this screen only reads grants. Voice/greeting editing
 * already lives under Card -> Playground -> Voice and is linked, not
 * duplicated here.
 */
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { get } from '../api'
import { useHelixStore } from '../store'
import { describeSaveFailure, type SaveFailure } from '../lib/saveFailure'
import { SaveErrorNotice } from '../components/SaveErrorNotice'
import { ChannelGrantList, type ChannelGrantView } from '../components/ModuleLists'

const card: React.CSSProperties = {
  background: 'var(--surface)', borderRadius: 10,
  border: '1px solid var(--line-2)', padding: '1.25rem', marginBottom: '1rem',
}

export function CommunicationsPage() {
  const currentCompany = useHelixStore((s) => s.currentCompany)
  const companyId = currentCompany?.id ?? null
  const [grants, setGrants] = useState<ChannelGrantView[]>([])
  const [failure, setFailure] = useState<SaveFailure | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!companyId) { setLoading(false); return }
    try {
      const res = await get<ChannelGrantView[]>(`/channels/${companyId}`)
      setGrants(res)
      setFailure(null)
    } catch (err) {
      setFailure(describeSaveFailure(err, 'Communication channels'))
    } finally {
      setLoading(false)
    }
  }, [companyId])

  useEffect(() => { void load() }, [load])

  return (
    <div>
      <div className="h1">Communications</div>
      <p style={{ color: 'var(--fg-2)', fontSize: '.85rem' }}>
        Channels granted on the selected company card and the tools each one
        unlocks. Every send stays approval-gated in the hold queue.
      </p>
      {failure && <SaveErrorNotice message={failure.message} hint={failure.hint} onDismiss={() => setFailure(null)} />}
      <div style={card}>
        <h2 style={{ marginTop: 0 }}>Channel grants</h2>
        {!companyId ? (
          <p role="status" style={{ color: 'var(--fg-2)' }}>Select a company from the top bar to see its communication channels.</p>
        ) : loading ? <p>Loading channels…</p> : (
          <ChannelGrantList grants={grants} errorMessage={failure ? failure.message : null} />
        )}
      </div>
      <p style={{ color: 'var(--fg-2)', fontSize: '.85rem' }}>
        Voice and greeting settings live in <Link to="/card">Card → Playground → Voice</Link>;
        there is no separate endpoint for them here, so this screen does not invent one.
      </p>
    </div>
  )
}
