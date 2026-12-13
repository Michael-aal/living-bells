import { useEffect, useState } from 'react'
import { api } from './api'
import './lock-screen.css'

function readIdentity() {
  try { return JSON.parse(localStorage.getItem('living_bells_lock_identity') || 'null') } catch { return null }
}

function initials(name = '') {
  return String(name).trim().split(/\\s+/).slice(0, 2).map(part => part[0] || '').join('').toUpperCase() || 'L'
}

export default function LockScreen({ onAuthenticated, onDeveloperSignIn, onRegisterChurch, onStaffSetup, theme = 'dark', onToggleTheme = () => {} }) {
  const [identity, setIdentity] = useState(readIdentity)
  const [switching, setSwitching] = useState(!readIdentity())
  const [email, setEmail] = useState(readIdentity()?.email || '')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [now, setNow] = useState(() => new Date())
  const [showPassword, setShowPassword] = useState(false)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 30000)
    return () => window.clearInterval(timer)
  }, [])

  async function unlock(event) {
    event.preventDefault()
    setError('')
    if (!email.trim()) { setSwitching(true); setError('Choose your account email to continue.'); return }
    setLoading(true)
    try {
      const result = await api.login({ email: email.trim().toLowerCase(), password, flow: 'lockscreen' })
      if (result.user?.role === 'DEV') throw new Error('Developer accounts must use the normal developer sign-in.')
      if (result.token) localStorage.setItem('living_bells_token', result.token)
      if (result.offline) localStorage.setItem('living_bells_offline_session', '1')
      else localStorage.removeItem('living_bells_offline_session')
      const savedIdentity = { name: result.user.name, email: result.user.email, role: result.user.role }
      localStorage.setItem('living_bells_lock_identity', JSON.stringify(savedIdentity))
      localStorage.setItem('living_bells_user', JSON.stringify(result.user))
      setIdentity(savedIdentity)
      onAuthenticated(result.user)
    } catch (err) {
      setError(err.message || 'Could not unlock this account.')
    } finally {
      setLoading(false)
    }
  }

  const dateLabel = now.toLocaleDateString('en-NG', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  const timeLabel = now.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: false })

  return <main className="lb-lock-screen">
    <div className="lb-lock-atmosphere" aria-hidden="true" />
    <header className="lb-lock-topbar">
      <div className="lb-lock-brand"><span className="lb-lock-mark">L</span><span><b>Living Bells</b><small>Secure church workspace</small></span></div>
      <button type="button" className="lb-lock-theme" onClick={onToggleTheme}>{theme === 'dark' ? 'Light appearance' : 'Dark appearance'}</button>
    </header>

    <section className="lb-lock-clock" aria-label="Current date and time">
      <div className="lb-lock-time">{timeLabel}</div>
      <div className="lb-lock-date">{dateLabel}</div>
    </section>

    <section className="lb-lock-panel">
      {identity && !switching ? <>
        <div className="lb-lock-avatar">{initials(identity.name)}</div>
        <h1>{identity.name || 'Welcome back'}</h1>
        <p className="lb-lock-role">{identity.role === 'ADMIN' ? 'Church administrator' : 'Staff account'}</p>
      </> : <>
        <div className="lb-lock-avatar">{initials(email || 'Living Bells')}</div>
        <h1>Sign in to Living Bells</h1>
        <p className="lb-lock-role">Select the account assigned to you.</p>
        <label className="lb-lock-email-label">Account email
          <input type="email" value={email} onChange={event => setEmail(event.target.value)} autoComplete="username" placeholder="name@church.org" required />
        </label>
      </>}
      <form onSubmit={unlock}>
        <label className="lb-lock-password-label" htmlFor="lb-lock-password">Password</label>
        <div className="lb-lock-password-wrap">
          <input id="lb-lock-password" type={showPassword ? 'text' : 'password'} value={password} onChange={event => setPassword(event.target.value)} autoComplete="current-password" placeholder="Enter your password" required autoFocus />
          <button type="button" onClick={() => setShowPassword(value => !value)} aria-label={showPassword ? 'Hide password' : 'Show password'}>{showPassword ? 'Hide' : 'Show'}</button>
        </div>
        {error && <p className="lb-lock-error" role="alert">{error}</p>}
        <button className="lb-lock-unlock" type="submit" disabled={loading || !password}>{loading ? 'Unlocking…' : 'Unlock'}</button>
      </form>
      {identity && <button type="button" className="lb-lock-switch" onClick={() => { setSwitching(true); setEmail(''); setPassword(''); setError('') }}>Use another account</button>}
      {!identity && <button type="button" className="lb-lock-switch" onClick={onStaffSetup}>Have a staff invitation?</button>}
    </section>

    <footer className="lb-lock-footer">
      <button type="button" onClick={onRegisterChurch}>Register a church</button>
      <span>·</span>
      <button type="button" onClick={onDeveloperSignIn}>Developer sign-in</button>
      <small>Protected access · Living Bells</small>
    </footer>
  </main>
}
