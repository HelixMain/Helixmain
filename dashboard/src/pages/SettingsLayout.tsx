import { Outlet } from 'react-router-dom'
import { useEffect, useState } from 'react'
import { SubNav, type SubTab } from '../components/SubNav'
import { api, signOut } from '../api'
import { Icon } from '../components/Icon'

/**
 * Settings — the account-level section. The sidebar's Control + Account groups
 * fold in here: AI & keys, Portfolio, Billing and Approvals are sub-tabs of one
 * page, reached from the Settings item at the right of the bottom bar. Sign out
 * is a small tab at the RIGHT end of the sub-tab strip (the old top-bar logout is
 * gone) — not a panel at the bottom of the page.
 */
export function SettingsLayout() {
  const [pending, setPending] = useState<number | null>(null)
  const [signingOut, setSigningOut] = useState(false)

  useEffect(() => {
    let live = true
    const poll = async () => {
      try {
        const d = await api.gkQueue()
        if (live) setPending((d.pending ?? []).length)
      } catch { if (live) setPending(null) }
    }
    poll()
    const t = setInterval(poll, 5000)
    return () => { live = false; clearInterval(t) }
  }, [])

  const tabs: SubTab[] = [
    { to: '/settings',           label: 'AI & Keys', icon: 'settings',  end: true },
    { to: '/settings/portfolio', label: 'Portfolio', icon: 'folder' },
    { to: '/settings/billing',   label: 'Billing',   icon: 'card' },
    { to: '/settings/approvals', label: 'Approvals', icon: 'approvals', badge: pending ?? undefined },
    { to: '/settings/security',  label: 'Security',  icon: 'approvals' },
    { to: '/settings/identity',  label: 'SID identity', icon: 'shield' },
    { to: '/settings/communications', label: 'Communications', icon: 'bell' },
    { to: '/settings/media',     label: 'Avatar & media', icon: 'layers' },
    { to: '/settings/console',   label: 'Developer console', icon: 'flask' },
    { to: '/settings/network',   label: 'Agent network', icon: 'users' },
    { to: '/settings/memory',    label: 'Memory & knowledge', icon: 'folder' },
    { to: '/settings/tools',     label: 'Tools & skills', icon: 'bolt' },
  ]

  return (
    <div>
      <div className="reveal" style={{ marginBottom: '1rem' }}>
        <div className="h1">Settings</div>
        <div className="sub" style={{ marginTop: 4 }}>
          Account settings — model &amp; keys, portfolio, billing and approvals.
        </div>
      </div>

      <SubNav tabs={tabs} right={
        <button className="subnav-action" disabled={signingOut}
          title="End this session on this device"
          onClick={() => { setSigningOut(true); void signOut() }}>
          <Icon name="logout" size={14} /> {signingOut ? 'Signing out…' : 'Sign out'}
        </button>
      } />

      <Outlet />
    </div>
  )
}
