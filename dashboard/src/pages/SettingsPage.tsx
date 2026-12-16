import { useEffect, useState } from 'react'
import { api } from '../api'
import { Icon } from '../components/Icon'
import { ModelPicker } from '../components/ModelPicker'
import type { SettingsResponse } from '../api'

import { isCredentialRef, REF_HELP } from '../lib/credentials'

const PROVIDER_LABEL: Record<string, string> = {
  deepseek: 'DeepSeek', openai: 'OpenAI', anthropic: 'Anthropic', gemini: 'Google Gemini',
  groq: 'Groq', openrouter: 'OpenRouter', mistral: 'Mistral',
}

const inputStyle: React.CSSProperties = {
  background: 'rgba(0,0,0,.28)', border: '1px solid var(--line-2)', borderRadius: 10,
  color: 'var(--fg)', padding: '.5rem .7rem', fontSize: '.85rem', width: '100%', outline: 'none',
}

export function SettingsPage() {
  const [data, setData] = useState<SettingsResponse | null>(null)
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null)

  useEffect(() => {
    api.getSettings()
      .then((s) => { setData(s); setProvider(s.provider); setModel(s.model) })
      .catch((e) => setMsg({ kind: 'bad', text: `Could not load settings: ${e instanceof Error ? e.message : e}` }))
  }, [])

  async function saveModel() {
    setBusy(true); setMsg(null)
    try {
      const res = await api.saveSettings({ provider, model })
      setData(res); setMsg({ kind: 'ok', text: 'Model & provider saved.' })
    } catch (e) {
      setMsg({ kind: 'bad', text: `Save failed: ${e instanceof Error ? e.message : e}` })
    } finally { setBusy(false) }
  }

  async function saveKey(p: string) {
    const v = (drafts[p] ?? '').trim()
    if (!v) return
    // Refuse a literal in the browser too, with the same words the server uses. Not a
    // security boundary (the server refuses as well), just a faster, plainer answer.
    if (!isCredentialRef(v)) {
      setMsg({ kind: 'bad', text: `That looks like a key, not a reference. Allowed forms: ${data?.refHelp ?? REF_HELP}` })
      return
    }
    setBusy(true); setMsg(null)
    try {
      // Also switch the active provider to this one so the key takes effect immediately
      const body: Parameters<typeof api.saveSettings>[0] = { keys: { [p]: v } }
      if (provider !== p) body.provider = p
      const res = await api.saveSettings(body)
      setData(res); setDrafts((d) => ({ ...d, [p]: '' }))
      if (provider !== p) setProvider(p)
      setMsg({ kind: 'ok', text: `${PROVIDER_LABEL[p] ?? p} key saved${provider !== p ? ` and set as active provider.` : '.'}` })
    } catch (e) {
      setMsg({ kind: 'bad', text: `Save failed: ${e instanceof Error ? e.message : e}` })
    } finally { setBusy(false) }
  }

  async function clearKey(p: string) {
    setBusy(true); setMsg(null)
    try {
      const res = await api.saveSettings({ keys: { [p]: '' } })
      setData(res); setMsg({ kind: 'ok', text: `${PROVIDER_LABEL[p] ?? p} key cleared.` })
    } catch (e) {
      setMsg({ kind: 'bad', text: `Clear failed: ${e instanceof Error ? e.message : e}` })
    } finally { setBusy(false) }
  }

  if (!data) {
    return <div className="sub" style={{ padding: '3rem', textAlign: 'center' }}>Loading settings…</div>
  }

  const providerNames = Object.keys(data.providers)
  const modelsForProvider = data.providers[provider]?.models ?? []

  return (
    <div style={{ maxWidth: 820, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 18 }}>
      {/* No title here — SettingsLayout owns the section header. */}
      <div className="reveal sub">
        Choose the model that powers extraction, campaigns and agents — and set provider API keys.
      </div>

      {msg && (
        <div className="glass reveal" style={{ padding: '.75rem 1rem', fontSize: '.85rem',
          borderColor: (msg.kind === 'ok' ? 'var(--ok)' : 'var(--bad)') + '55',
          color: msg.kind === 'ok' ? 'var(--ok)' : 'var(--bad)' }}>
          {msg.text}
        </div>
      )}

      {/* Model & provider */}
      <section className="glass reveal reveal-1" style={{ padding: 'var(--pad)' }}>
        <div className="h2" style={{ marginBottom: 4 }}>Model & provider</div>
        <div className="sub" style={{ marginBottom: 14 }}>Applies to every LLM call the API makes.</div>

        <div className="bento">
          <div className="col-6">
            <label className="sub" style={{ display: 'block', marginBottom: 6 }}>Provider</label>
            <select style={inputStyle} value={provider} onChange={(e) => {
              const p = e.target.value
              setProvider(p)
              // A model from another provider is not offered there; keep the picker honest.
              const next = data.providers[p]?.models ?? []
              if (model && !next.includes(model)) setModel(next[0] ?? '')
            }}>
              {providerNames.map((p) => (
                <option key={p} value={p}>{PROVIDER_LABEL[p] ?? p}{data.providers[p].hasKey ? ' ✓' : ''}</option>
              ))}
            </select>
          </div>
          <div className="col-6">
            <label className="sub" style={{ display: 'block', marginBottom: 6 }}>Model</label>
            <ModelPicker value={model} options={modelsForProvider} placeholder="deepseek-chat"
                         onChange={setModel} />
            <div className="sub" style={{ fontSize: '.72rem', marginTop: 6 }}>
              Pick from this provider's list, or Custom for a model newer than this build.
            </div>
          </div>
        </div>

        <button className="btn btn-primary" onClick={saveModel} disabled={busy} style={{ marginTop: 14 }}>
          <Icon name="check" size={14} /> Save model
        </button>
      </section>

      {/* API keys */}
      <section className="glass reveal reveal-2" style={{ padding: 'var(--pad)' }}>
        <div className="h2" style={{ marginBottom: 4 }}>Provider credentials</div>
        <div className="sub" style={{ marginBottom: 14 }}>
          This page stores a <b>reference</b>, never the key itself. The value is resolved server-side at
          call time, so <span className="mono">settings.json</span> (0600) can be copied and diffed without
          leaking anything. Allowed forms: <span className="mono">{data.refHelp ?? REF_HELP}</span>.
          Env vars still work as a fallback.
        </div>

        {data.legacy?.count > 0 && (
          <div style={{ background: 'rgba(248,113,113,.10)', border: '1px solid rgba(248,113,113,.35)',
            borderRadius: 11, padding: '.7rem .9rem', fontSize: '.8rem', color: 'var(--fg-2)', marginBottom: 12 }}>
            <b>Literal keys found in the settings file</b> for{' '}
            {data.legacy.providers.join(', ')}. They are <b>not being used</b>. Run{' '}
            <span className="mono">python3 infra/migrate-settings-keys.py --apply</span> to move them behind a
            reference, then reload this page.
          </div>
        )}

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {providerNames.map((p) => {
            const info = data.providers[p]
            const active = p === provider
            return (
              <div key={p} style={{
                display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap',
                padding: '10px 12px', borderRadius: 12,
                border: `1px solid ${active ? 'rgba(129,140,248,.35)' : 'var(--line)'}`,
                background: active ? 'rgba(129,140,248,.06)' : 'transparent',
              }}>
                <div style={{ minWidth: 110 }}>
                  <div style={{ fontWeight: 600, fontSize: '.85rem' }}>{PROVIDER_LABEL[p] ?? p}</div>
                  <span className="pill" style={{
                    color: info.hasKey ? 'var(--ok)' : 'var(--fg-3)',
                    borderColor: (info.hasKey ? 'var(--ok)' : 'var(--fg-3)') + '55',
                    marginTop: 4,
                  }}>
                    {info.hasKey ? `set · ${info.source}` : 'not set'}
                  </span>
                </div>
                <div className="sub mono" style={{ minWidth: 70, fontSize: '.72rem', wordBreak: 'break-all' }}>
                  {info.legacy ? 'legacy literal' : info.ref ?? (info.hasKey ? 'env fallback' : '—')}
                </div>
                <input
                  style={{ ...inputStyle, flex: 1, minWidth: 180 }}
                  type="text"
                  spellCheck={false}
                  placeholder={info.ref ? 'replace reference…' : 'env:OPENAI_API_KEY'}
                  value={drafts[p] ?? ''}
                  onChange={(e) => setDrafts((d) => ({ ...d, [p]: e.target.value }))}
                />
                <button className="btn" disabled={busy || !(drafts[p] ?? '').trim()} onClick={() => saveKey(p)}>
                  Save
                </button>
                {info.hasKey && info.source === 'settings' && (
                  <button className="btn btn-ghost" disabled={busy} onClick={() => clearKey(p)}
                          style={{ color: 'var(--bad)' }}>
                    Clear
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </section>
    </div>
  )
}
