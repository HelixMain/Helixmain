import { Link } from 'react-router-dom'
import type { ReactNode } from 'react'
import { Icon } from './Icon'

/** Public, read-only directory chrome. No login, key field, or owner controls. */
export function PublicShell({ children }: { children: ReactNode }) {
  return (
    <div style={{ minHeight: '100vh', position: 'relative' }}>
      <div className="aurora" />
      <div style={{ position: 'relative', zIndex: 1, maxWidth: 1060, margin: '0 auto', padding: '22px 20px 60px' }}>
        <header style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          gap: 14, flexWrap: 'wrap', marginBottom: 28,
        }}>
          <Link to="/" style={{
            display: 'inline-flex', alignItems: 'center', gap: '.6rem', textDecoration: 'none', color: 'var(--fg)',
          }}>
            <span style={{
              width: 34, height: 34, borderRadius: 10, display: 'grid', placeItems: 'center',
              background: 'linear-gradient(140deg, var(--brand), var(--violet))',
              boxShadow: 'var(--glow)', color: 'var(--bg)',
            }}>
              <Icon name="bolt" size={18} />
            </span>
            <span>
              <span style={{ display: 'block', fontWeight: 750, fontSize: '1.02rem', letterSpacing: '-.02em' }}>
                Helix<span className="grad-text">Main</span>
              </span>
              <span className="sub" style={{ display: 'block', fontSize: '.68rem' }}>Public directory</span>
            </span>
          </Link>
          <nav style={{ display: 'flex', gap: '.5rem', flexWrap: 'wrap', alignItems: 'center' }}>
            <Link className="btn btn-ghost" to="/" style={{ textDecoration: 'none' }}>Directory</Link>
            <Link className="btn btn-primary" to="/submit" style={{ textDecoration: 'none' }}>
              <Icon name="onboard" size={15} /> Submit a card
            </Link>
          </nav>
        </header>
        <main>{children}</main>
        <footer className="sub" style={{ marginTop: 42, fontSize: '.72rem', lineHeight: 1.6 }}>
          Read-only public directory. Only owner-approved cards are listed; submitted cards remain
          unlisted drafts until a separate internal review and listing action.
        </footer>
      </div>
    </div>
  )
}
