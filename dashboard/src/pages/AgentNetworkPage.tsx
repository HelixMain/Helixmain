/**
 * Agent network (MASTER section 11) — the live agent roster from
 * GET /agents (account agent, directory agent when configured, and one
 * card agent per company the caller may act on, each with its live
 * channel status). A refused probe renders the named error state.
 */
import { useCallback, useEffect, useState } from 'react'
import { get } from '../api'
import { describeSaveFailure, type SaveFailure } from '../lib/saveFailure'
import { SaveErrorNotice } from '../components/SaveErrorNotice'
import { AgentNetworkList, type AgentNetworkView } from '../components/ModuleLists'

const card: React.CSSProperties = {
  background: 'var(--surface)', borderRadius: 10,
  border: '1px solid var(--line-2)', padding: '1.25rem', marginBottom: '1rem',
}

export function AgentNetworkPage() {
  const [agents, setAgents] = useState<AgentNetworkView[]>([])
  const [failure, setFailure] = useState<SaveFailure | null>(null)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    try {
      const res = await get<{ agents: AgentNetworkView[] }>('/agents')
      setAgents(res.agents)
      setFailure(null)
    } catch (err) {
      setFailure(describeSaveFailure(err, 'Agent network'))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  return (
    <div>
      <div className="h1">Agent network</div>
      <p style={{ color: 'var(--fg-2)', fontSize: '.85rem' }}>
        Agents the API reports right now, with live status per agent.
      </p>
      {failure && <SaveErrorNotice message={failure.message} hint={failure.hint} onDismiss={() => setFailure(null)} />}
      <div style={card}>
        <h2 style={{ marginTop: 0 }}>Agents</h2>
        {loading ? <p>Loading agent network…</p> : <AgentNetworkList agents={agents} errorMessage={failure ? failure.message : null} />}
      </div>
    </div>
  )
}
