import { useState } from 'react'
import { api } from './api'
import './ChurchOnboarding.css'

export default function ChurchOnboarding({ user, onCompleted, onLogout, theme = 'light', onToggleTheme = () => {} }) {
  const [form, setForm] = useState({ name: '', denomination: '', address: '', contactEmail: user.email || '', phone: '' })
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const update = (key, value) => setForm(current => ({ ...current, [key]: value }))

  async function submit(event) {
    event.preventDefault()
    if (saving) return
    setSaving(true)
    setError('')
    try {
      const result = await api.completeChurchOnboarding({
        name: form.name.trim(),
        denomination: form.denomination.trim(),
        address: form.address.trim(),
        contactEmail: form.contactEmail.trim().toLowerCase(),
        phone: form.phone.trim(),
      })
      if (!result.user?.churchId) throw new Error('The church owner assignment could not be confirmed. Please sign in again.')
      onCompleted(result.user)
    } catch (err) {
      setError(err.message || 'Could not complete Church registration')
    } finally {
      setSaving(false)
    }
  }

  return <main className="church-onboarding-shell">
    <button type="button" className="theme-toggle church-onboarding-theme" onClick={onToggleTheme} aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`}>
      <span aria-hidden="true">{theme === 'dark' ? '☀' : '☾'}</span><span className="theme-toggle-label">{theme === 'dark' ? 'Light mode' : 'Dark mode'}</span>
    </button>
    <section className="church-onboarding-card">
      <div className="church-onboarding-brand"><span>L</span><div><b>Living Bells</b><small>Church operations</small></div></div>
      <span className="church-onboarding-eyebrow">First-time setup · Step 1 of 1</span>
      <h1>Register your Church</h1>
      <p className="church-onboarding-intro">Welcome, {user.name}. Complete your Church profile before entering the Admin Dashboard. This Church will be securely linked to your administrator account.</p>
      <div className="church-onboarding-owner"><span>Administrator</span><strong>{user.name}</strong><small>{user.email}</small></div>
      {error && <div className="church-onboarding-error" role="alert">{error}</div>}
      <form onSubmit={submit}>
        <label>Church name<input value={form.name} onChange={event => update('name', event.target.value)} minLength="2" maxLength="120" autoComplete="organization" placeholder="Enter your church name" required /></label>
        <label>Denomination <span>(optional)</span><input value={form.denomination} onChange={event => update('denomination', event.target.value)} maxLength="120" placeholder="e.g. Pentecostal, Anglican, Baptist" /></label>
        <label>Church address / location <span>(optional)</span><input value={form.address} onChange={event => update('address', event.target.value)} maxLength="240" autoComplete="street-address" placeholder="Church address or city" /></label>
        <div className="church-onboarding-grid">
          <label>Contact email<input type="email" value={form.contactEmail} onChange={event => update('contactEmail', event.target.value)} autoComplete="email" /></label>
          <label>Phone number<input type="tel" value={form.phone} onChange={event => update('phone', event.target.value)} maxLength="40" autoComplete="tel" /></label>
        </div>
        <button className="church-onboarding-submit" disabled={saving || form.name.trim().length < 2}>{saving ? 'Registering Church…' : 'Register Church & Open Dashboard'}</button>
      </form>
      <p className="church-onboarding-footnote">Your registration is saved securely. You will go directly to your Admin Dashboard after it succeeds.</p>
      <button type="button" className="church-onboarding-logout" onClick={onLogout}>Log out</button>
    </section>
  </main>
}
