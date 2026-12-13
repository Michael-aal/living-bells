import { useEffect, useState } from 'react'
import { api } from './api'
import './lock-screen.css'
function readIdentity() { try { return JSON.parse(localStorage.getItem('living_bells_lock_identity') || 'null') } catch { return null } }
function initials(name = '') { return String(name).trim().split(/\s+/).slice(0, 2).map(part => part[0] || '').join('').toUpperCase() || 'L' }

export default function LockScreen({ onAuthenticated, onStaffRegistration, theme = 'dark', onToggleTheme = () => {} }) {
  const [identity] = useState(readIdentity)
  const [role, setRole] = useState('')
  const [stage, setStage] = useState('role')
  const [email, setEmail] = useState('')
  const [credential, setCredential] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [showCredential, setShowCredential] = useState(false)
  const [now, setNow] = useState(() => new Date())
  useEffect(() => { const timer = window.setInterval(() => setNow(new Date()), 30000); return () => window.clearInterval(timer) }, [])

  function chooseRole(nextRole) {
    setRole(nextRole); setError(''); setCredential('')
    if (identity?.role === nextRole && identity?.email) { setEmail(identity.email); setStage('unlock') }
    else { setEmail(''); setStage('identity') }
  }
  function continueWithEmail(event) {
    event.preventDefault(); setError('')
    const normalized = email.trim().toLowerCase()
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) { setError('Enter the email address assigned to your account.'); return }
    setEmail(normalized); setStage('unlock')
  }
  async function unlock(event) {
    event.preventDefault(); setError('')
    if (!credential.trim()) return
    setLoading(true)
    try {
      const result = await api.login({ email: email.trim().toLowerCase(), password: credential, flow: 'lockscreen', role })
      if (result.user?.role !== role) throw new Error('The selected role does not match this account.')
      if (result.token) localStorage.setItem('living_bells_token', result.token)
      if (result.offline) localStorage.setItem('living_bells_offline_session', '1')
      else localStorage.removeItem('living_bells_offline_session')
      const saved = { name: result.user.name, email: result.user.email, role: result.user.role }
      localStorage.setItem('living_bells_lock_identity', JSON.stringify(saved))
      localStorage.setItem('living_bells_user', JSON.stringify(result.user))
      onAuthenticated(result.user)
    } catch (err) { setError(err.message || 'Could not unlock this account.') }
    finally { setLoading(false) }
  }
  const date = now.toLocaleDateString('en-NG', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  const time = now.toLocaleTimeString('en-NG', { hour: '2-digit', minute: '2-digit', hour12: false })
  return <main className="lb-auth-screen">
    <div className="lb-auth-atmosphere" aria-hidden="true" />
    <header className="lb-auth-topbar">
      <div className="lb-auth-brand"><span className="lb-auth-mark">L</span><span><b>Living Bells</b><small>Secure church workspace</small></span></div>
      <button type="button" className="lb-auth-theme" onClick={onToggleTheme}>{theme === 'dark' ? 'Light appearance' : 'Dark appearance'}</button>
    </header>
    {stage === 'role' && <>
      <section className="lb-auth-clock"><div className="lb-auth-time">{time}</div><div className="lb-auth-date">{date}</div></section>
      <section className="lb-auth-role-panel">
        <span className="lb-auth-eyebrow">SECURE WORKSPACE</span><h1>Choose your role</h1><p>Select the account type assigned to you.</p>
        <button className="lb-auth-role-card" type="button" onClick={() => chooseRole('ADMIN')}><span className="lb-auth-role-icon">A</span><span><b>Administrator</b><small>Church management access</small></span><span className="lb-auth-chevron">›</span></button>
        <button className="lb-auth-role-card" type="button" onClick={() => chooseRole('STAFF')}><span className="lb-auth-role-icon">S</span><span><b>Staff</b><small>Staff workspace access</small></span><span className="lb-auth-chevron">›</span></button>
        <button className="lb-auth-role-card" type="button" onClick={() => chooseRole('DEV')}><span className="lb-auth-role-icon">D</span><span><b>Developer</b><small>Platform administration access</small></span><span className="lb-auth-chevron">›</span></button>
      </section>
    </>}
    {stage === 'identity' && <>
      <section className="lb-auth-clock compact"><div className="lb-auth-time">{time}</div><div className="lb-auth-date">{date}</div></section>
      <section className="lb-auth-panel">
        <button className="lb-auth-back" type="button" onClick={() => { setStage('role'); setRole(''); setError('') }}>← Change role</button>
        <div className="lb-auth-avatar">{role === 'ADMIN' ? 'A' : role === 'DEV' ? 'D' : 'S'}</div><h1>{role === 'ADMIN' ? 'Administrator' : role === 'DEV' ? 'Developer' : 'Staff'} sign-in</h1><p className="lb-auth-subtitle">Enter the email address assigned to your account.</p>
        <form onSubmit={continueWithEmail}><label htmlFor="lb-auth-email">Account email</label><input id="lb-auth-email" className="lb-auth-input" type="email" autoComplete="username" value={email} onChange={e => setEmail(e.target.value)} placeholder="name@church.org" required autoFocus />{error && <p className="lb-auth-error" role="alert">{error}</p>}<button className="lb-auth-submit" type="submit">Continue</button></form>
        {role === 'STAFF' && <button type="button" className="lb-auth-register" onClick={onStaffRegistration}>Have a staff registration code?</button>}
      </section>
    </>}
    {stage === 'unlock' && <>
      <section className="lb-auth-clock compact"><div className="lb-auth-time">{time}</div><div className="lb-auth-date">{date}</div></section>
      <section className="lb-auth-panel">
        <button className="lb-auth-back" type="button" onClick={() => { setStage('role'); setRole(''); setCredential(''); setError('') }}>← Change role</button>
        <div className="lb-auth-avatar">{initials(identity?.role === role && identity?.email === email ? identity.name : role)}</div>
        <h1>{identity?.role === role && identity?.email === email ? identity.name : (role === 'ADMIN' ? 'Administrator' : role === 'DEV' ? 'Developer' : 'Staff')}</h1><p className="lb-auth-subtitle">{email}</p>
        <form onSubmit={unlock}><label htmlFor="lb-auth-credential">Password</label><div className="lb-auth-input-wrap"><input id="lb-auth-credential" className="lb-auth-input" type={showCredential ? 'text' : 'password'} autoComplete="current-password" value={credential} onChange={e => setCredential(e.target.value)} placeholder="Enter your password" required autoFocus /><button type="button" className="lb-auth-reveal" onClick={() => setShowCredential(v => !v)}>{showCredential ? 'Hide' : 'Show'}</button></div>{error && <p className="lb-auth-error" role="alert">{error}</p>}<button className="lb-auth-submit" type="submit" disabled={loading || !credential}>{loading ? 'Unlocking…' : 'Unlock workspace'}</button></form>
        <button type="button" className="lb-auth-register" onClick={() => { setStage('identity'); setCredential(''); setError('') }}>Use another account</button>
      </section>
    </>}
    <footer className="lb-auth-footer"><small>Protected access · Living Bells</small></footer>
  </main>
}
