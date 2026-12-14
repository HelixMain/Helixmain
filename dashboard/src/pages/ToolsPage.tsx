/**
 * Tools / skills (MASTER section 11) — the published MCP tool catalogue,
 * read live from GET /tools/catalogue (parsed server-side from the
 * generated inventory declaration, never a second hand-kept list).
 * Effect is deny-by-default: only tools the declaration marks read-only
 * are read-only; unclassified tools publish as consequential.
 */
import { useCallback, useEffect, useState } from 'react'
import { get } from '../api'
import { describeSaveFailure, type SaveFailure } from '../lib/saveFailure'
import { SaveErrorNotice } from '../components/SaveErrorNotice'
import { ToolCatalogueList, type ToolCatalogueView } from '../components/ModuleLists'

const card: React.CSSProperties = {
  background: 'var(--surface)', borderRadius: 10,
  border: '1px solid var(--line-2)', padding: '1.25rem', marginBottom: '1rem',
}

export function ToolsPage() {
  const [catalogue, setCatalogue] = useState<ToolCatalogueView | null>(null)
  const [failure, setFailure] = useState<SaveFailure | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    try {
      const res = await get<{ catalogue: ToolCatalogueView }>('/tools/catalogue')
      setCatalogue(res.catalogue)
      setFailure(null)
    } catch (err) {
      setFailure(describeSaveFailure(err, 'Tool catalogue'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  return (
    <div>
      <div className="h1">Tools &amp; skills</div>
      <p style={{ color: 'var(--fg-2)', fontSize: '.85rem' }}>
        The MCP tool catalogue exactly as published — name, purpose,
        required keys, and read-only vs consequential effect.
      </p>
      {failure && <SaveErrorNotice message={failure.message} hint={failure.hint} onDismiss={() => setFailure(null)} />}
      <div style={card}>
        {loading ? <p>Loading tool catalogue…</p> : (
          <ToolCatalogueList catalogue={catalogue} errorMessage={failure ? failure.message : null} />
        )}
      </div>
    </div>
  )
}
