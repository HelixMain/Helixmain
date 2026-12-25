import { Link } from 'react-router-dom'
import type { ReactNode } from 'react'
import { Icon } from './Icon'

/** Public, read-only directory chrome. No login, key field, or owner controls. */
export function PublicShell({ children }: { children: ReactNode }) {
  return (
    <div className="public-shell" style={{ minHeight: '100vh', position: 'relative' }}>
      <div className="signal-backdrop" aria-hidden="true" />
      <div className="public-frame">
        <header className="site-header">
          <Link to="/" className="brand-lockup" aria-label="HelixMain public directory">
            <span className="brand-emblem" aria-hidden="true">
              <Icon name="bolt" size={20} />
            </span>
            <span>
              <span className="brand-title">HelixMain</span>
              <span className="brand-sub">Public directory</span>
            </span>
          </Link>
          <nav className="site-nav" aria-label="Directory">
            <Link className="btn btn-ghost" to="/">Directory</Link>
            <Link className="btn btn-primary" to="/submit">
              <Icon name="onboard" size={15} /> Submit a card
            </Link>
          </nav>
        </header>
        <main>{children}</main>
        <footer className="public-foot">
          Read-only public directory. Only owner-approved cards are listed; submitted cards remain
          unlisted drafts until a separate internal review and listing action.
        </footer>
      </div>
    </div>
  )
}
