/**
 * Avatar / media (MASTER section 11) — images generated for the selected
 * company, read live from GET /images/:companyId, with generation wired
 * to POST /images/generate. The API keeps generated images in an
 * in-memory cache for this server run; the list says so when empty
 * instead of pretending persistence. A provider failure surfaces the
 * server's named error (e.g. ALL_PROVIDERS_FAILED).
 */
import { useCallback, useEffect, useState } from 'react'
import { get, post } from '../api'
import { useHelixStore } from '../store'
import { describeSaveFailure, type SaveFailure } from '../lib/saveFailure'
import { SaveErrorNotice } from '../components/SaveErrorNotice'
import { CompanyImageList, type CompanyImageView } from '../components/ModuleLists'

const card: React.CSSProperties = {
  background: 'var(--surface)', borderRadius: 10,
  border: '1px solid var(--line-2)', padding: '1.25rem', marginBottom: '1rem',
}

const ASSET_TYPES = ['product', 'hero', 'social', 'logo_concept', 'background'] as const

export function AvatarMediaPage() {
  const currentCompany = useHelixStore((s) => s.currentCompany)
  const companyId = currentCompany?.id ?? null
  const [images, setImages] = useState<CompanyImageView[]>([])
  const [failure, setFailure] = useState<SaveFailure | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [prompt, setPrompt] = useState('')
  const [assetType, setAssetType] = useState<(typeof ASSET_TYPES)[number]>('hero')
  const [generating, setGenerating] = useState(false)

  const load = useCallback(async () => {
    if (!companyId) { setLoading(false); return }
    try {
      const res = await get<CompanyImageView[]>(`/images/${companyId}`)
      setImages(res)
      setFailure(null)
    } catch (err) {
      setFailure(describeSaveFailure(err, 'Media'))
    } finally {
      setLoading(false)
    }
  }, [companyId])

  useEffect(() => { void load() }, [load])

  async function generate() {
    if (!companyId || generating) return
    setGenerating(true)
    try {
      await post('/images/generate', { companyId, prompt: prompt.trim(), assetType })
      setFailure(null)
      setNotice('Image generated.')
      await load()
    } catch (err) {
      setFailure(describeSaveFailure(err, 'Image generation'))
    } finally {
      setGenerating(false)
    }
  }

  return (
    <div>
      <div className="h1">Avatar &amp; media</div>
      <p style={{ color: 'var(--fg-2)', fontSize: '.85rem' }}>
        Media generated for the selected company. The API serves this list
        from its in-memory cache for the current server run.
      </p>
      {failure && <SaveErrorNotice message={failure.message} hint={failure.hint} onDismiss={() => setFailure(null)} />}
      {notice && <div role="status" style={{ margin: '.5rem 0', fontSize: '.85rem' }}>{notice}</div>}
      <div style={card}>
        <h2 style={{ marginTop: 0 }}>Generate image</h2>
        {!companyId ? (
          <p role="status" style={{ color: 'var(--fg-2)' }}>Select a company from the top bar to generate media.</p>
        ) : (
          <div style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', alignItems: 'baseline' }}>
            <input
              aria-label="Image prompt"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="Describe the image…"
              style={{ flex: '1 1 260px', padding: '.4rem' }}
            />
            <select aria-label="Asset type" value={assetType} onChange={(e) => setAssetType(e.target.value as (typeof ASSET_TYPES)[number])}>
              {ASSET_TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
            <button disabled={generating || !prompt.trim()} onClick={() => void generate()}>
              {generating ? 'Generating…' : 'Generate'}
            </button>
          </div>
        )}
      </div>
      <div style={card}>
        <h2 style={{ marginTop: 0 }}>Company media</h2>
        {!companyId ? (
          <p role="status" style={{ color: 'var(--fg-2)' }}>Select a company from the top bar to see its media.</p>
        ) : loading ? <p>Loading media…</p> : (
          <CompanyImageList images={images} errorMessage={failure ? failure.message : null} />
        )}
      </div>
    </div>
  )
}
