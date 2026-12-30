import { useCallback, useEffect, useState, type FormEvent } from 'react'

function baseHeaders(): Record<string, string> {
  return { 'content-type': 'application/json' }
}

function formatSetupError(status: number, serverError?: string): string {
  if (serverError) return serverError
  if (status === 403) return 'Incorrect admin password (API 403)'
  if (status === 409) return 'MFA is already enabled. Disable it before setting it up again (API 409)'
  if (status === 429) return 'Too many failed attempts — try again later (API 429)'
  if (status >= 500) return `Server error during MFA setup (API ${status})`
  return `Setup failed (API ${status})`
}

export function MfaSetupPanel() {
  const [enabled, setEnabled] = useState<boolean | null>(null)
  const [statusLoading, setStatusLoading] = useState(true)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [showSetupForm, setShowSetupForm] = useState(false)
  const [setupPassword, setSetupPassword] = useState('')
  const [qrPng, setQrPng] = useState<string | null>(null)
  const [otpUri, setOtpUri] = useState<string | null>(null)
  const [verifyCode, setVerifyCode] = useState('')
  const [message, setMessage] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const loadStatus = useCallback(async () => {
    setStatusLoading(true)
    setStatusError(null)
    try {
      const res = await fetch('/api/admin/mfa/status')
      if (!res.ok) {
        const b = await res.json().catch(() => ({})) as { error?: string }
        setEnabled(null)
        setStatusError(b.error ?? `Failed to load MFA status (API ${res.status})`)
        return
      }
      const d = await res.json().catch(() => null) as { enabled?: boolean } | null
      if (d && typeof d.enabled === 'boolean') {
        setEnabled(d.enabled)
      } else {
        setEnabled(null)
        setStatusError('Invalid MFA status response')
      }
    } catch (e) {
      setEnabled(null)
      setStatusError(e instanceof Error ? e.message : 'Failed to load MFA status')
    } finally {
      setStatusLoading(false)
    }
  }, [])

  useEffect(() => { void loadStatus() }, [loadStatus])

  async function setup(e: FormEvent) {
    e.preventDefault()
    if (!setupPassword) {
      setError('Enter your current admin password to set up MFA')
      return
    }
    setBusy(true); setError(null); setMessage(null); setQrPng(null); setOtpUri(null)
    try {
      const res = await fetch('/api/admin/mfa/setup', {
        method: 'POST',
        headers: baseHeaders(),
        body: JSON.stringify({ password: setupPassword })
      })
      const b = await res.json().catch(() => ({})) as { qrPng?: string; otpUri?: string; error?: string }
      if (!res.ok) {
        setError(formatSetupError(res.status, b.error))
        if (res.status === 409) {
          setSetupPassword('')
          setShowSetupForm(false)
          await loadStatus()
        }
      } else if (b.qrPng && b.otpUri) {
        setSetupPassword('')
        setShowSetupForm(false)
        setQrPng(b.qrPng)
        setOtpUri(b.otpUri)
        setMessage('Scan the QR in Google Authenticator / Authy, then enter a 6-digit code below to activate.')
      } else {
        setError('Invalid MFA setup response')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Setup failed')
    } finally {
      setBusy(false)
    }
  }

  async function enable() {
    if (!/^\d{6}$/.test(verifyCode)) { setError('Enter 6-digit code'); return }
    setBusy(true); setError(null); setMessage(null)
    try {
      const res = await fetch('/api/admin/mfa/enable', {
        method: 'POST',
        headers: baseHeaders(),
        body: JSON.stringify({ code: verifyCode })
      })
      if (!res.ok) {
        const b = await res.json().catch(() => ({})) as { error?: string }
        setError(b.error ?? `Verification failed (API ${res.status})`)
      } else {
        setMessage('MFA enabled. You will need this code on every future login.')
        setQrPng(null); setOtpUri(null); setVerifyCode('')
        await loadStatus()
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Verification failed')
    } finally {
      setBusy(false)
    }
  }

  async function disable() {
    const raw = prompt('Enter current 6-digit MFA code to disable:')
    if (raw === null) return
    const code = raw.trim()
    if (!/^\d{6}$/.test(code)) { setError('Enter a valid 6-digit code'); return }
    setBusy(true); setError(null); setMessage(null)
    try {
      const res = await fetch('/api/admin/mfa/disable', {
        method: 'POST',
        headers: baseHeaders(),
        body: JSON.stringify({ code })
      })
      if (!res.ok) {
        const b = await res.json().catch(() => ({})) as { error?: string }
        setError(b.error ?? `Disable failed (API ${res.status})`)
      } else {
        setMessage('MFA disabled.')
        await loadStatus()
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Disable failed')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="panel">
      <h2>Multi-factor authentication</h2>
      <p className="muted small">
        Time-based one-time password (TOTP) — works with Google Authenticator, Authy, 1Password, Microsoft Authenticator.
      </p>

      <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 12 }}>
        <strong>Status:</strong>
        {statusLoading ? <span className="muted">Loading…</span>
          : enabled === null ? <span className="muted">Unavailable</span>
          : enabled ? <span className="score high">Enabled</span>
          : <span className="muted">Disabled</span>}
        {!statusLoading && enabled === null && (
          <button className="ghost small" onClick={() => void loadStatus()} disabled={busy}>Retry</button>
        )}
        {!statusLoading && enabled === false && !showSetupForm && !qrPng && (
          <button
            className="primary"
            onClick={() => { setShowSetupForm(true); setError(null); setMessage(null) }}
            disabled={busy}
          >
            Set up MFA
          </button>
        )}
        {!statusLoading && enabled === true && (
          <button className="ghost" onClick={disable} disabled={busy} style={{ color: 'var(--bad)' }}>Disable MFA</button>
        )}
      </div>

      {statusError && <div className="error" style={{ marginBottom: 8 }}>{statusError}</div>}

      {!statusLoading && enabled === false && showSetupForm && !qrPng && (
        <form onSubmit={setup} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
          <input
            type="password"
            className="project"
            autoComplete="current-password"
            placeholder="Current admin password"
            value={setupPassword}
            onChange={e => { setSetupPassword(e.target.value); setError(null) }}
            disabled={busy}
            autoFocus
          />
          <button type="submit" className="primary" disabled={busy || !setupPassword}>
            {busy ? 'Starting…' : 'Continue'}
          </button>
          <button
            type="button"
            className="ghost"
            disabled={busy}
            onClick={() => { setShowSetupForm(false); setSetupPassword(''); setError(null) }}
          >
            Cancel
          </button>
        </form>
      )}

      {qrPng && (
        <div className="mfa-setup">
          <img src={qrPng} alt="MFA QR code" style={{ display: 'block', margin: '8px 0', borderRadius: 6 }} />
          <details style={{ marginBottom: 12 }}>
            <summary className="muted small">Can't scan? Show manual entry URI</summary>
            <code className="token-display">{otpUri}</code>
          </details>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input
              className="project"
              style={{ letterSpacing: 4, textAlign: 'center', fontSize: 18, width: 160 }}
              placeholder="000000"
              value={verifyCode}
              onChange={e => setVerifyCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              maxLength={6}
            />
            <button className="primary" onClick={enable} disabled={busy || verifyCode.length !== 6}>
              Activate
            </button>
          </div>
        </div>
      )}

      {message && <div className="muted small" style={{ marginTop: 8 }}>{message}</div>}
      {error && <div className="error" style={{ marginTop: 8 }}>{error}</div>}
    </div>
  )
}
