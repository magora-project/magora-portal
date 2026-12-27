import { Link, useLocation } from 'react-router-dom'
import { useAuth } from '../../lib/auth'
import { NAV_ITEMS } from '../../lib/navItems'
import { AccountMenu } from '../Navbar'
import ListenButton from '../ListenButton'
import Lockup from './Lockup'
import './v4.css'

export default function NavbarV4() {
  const { pathname } = useLocation()
  const { user, listener, signOut, openSignIn } = useAuth()
  const cls = (path) => `v4-nav-link${pathname === path ? ' v4-active' : ''}`

  return (
    <nav className="v4-nav" aria-label="Primary">
      <div className="v4-nav-top">
        <Link to="/" className="v4-nav-lockup" aria-label="Magora Project home"><Lockup /></Link>
        <div className="v4-nav-actions">
          <span className="v4-listen-badge"><ListenButton variant="badge" /></span>
          {user ? (
            // A new user closes the menu and the profile editor, whose form holds the old user's profile.
            <AccountMenu key={user.id} user={user} listener={listener} signOut={signOut} />
          ) : (
            <button type="button" className="v4-nav-signin" onClick={openSignIn}>Sign in</button>
          )}
        </div>
      </div>
      <div className="v4-nav-links">
        {NAV_ITEMS.map(({ path, label, gated }) => (
          <Link
            key={path}
            to={path}
            className={cls(path)}
            onClick={gated && !user ? (e) => { e.preventDefault(); openSignIn() } : undefined}
          >
            {label}
          </Link>
        ))}
        <Link to="/donate" className={cls('/donate')}>Donate</Link>
      </div>
    </nav>
  )
}
