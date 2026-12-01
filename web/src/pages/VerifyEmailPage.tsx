import { useEffect, useRef, useState } from 'react'
import { Link, Navigate, useSearchParams } from 'react-router-dom'
import { apiRequest, errorText, type Session } from '../api'
import { useAuth } from '../auth/useAuth'
import { ResendVerification } from '../components/ResendVerification'

// The emailed link looks like /verify-email?token=...
// This page sends the token to the API, which verifies the email and hands back a login,
// so the new user lands on their work orders without typing their password again.
export function VerifyEmailPage() {
  const [searchParams] = useSearchParams()
  const token = searchParams.get('token') ?? ''
  const { startSession } = useAuth()
  const [error, setError] = useState('')
  const [verified, setVerified] = useState(false)
  // The token only works once, so never send it twice (React may run effects twice in development).
  const sent = useRef(false)

  useEffect(() => {
    if (!token || sent.current) return
    sent.current = true
    apiRequest<Session>('/api/auth/verify-email', { method: 'POST', body: { token } })
      .then((session) => {
        startSession(session)
        setVerified(true)
      })
      .catch((err: unknown) => setError(errorText(err)))
  }, [token, startSession])

  if (verified) return <Navigate to="/" replace />

  if (!token || error) {
    return (
      <div className="auth-page">
        <section className="auth-card" aria-labelledby="verify-heading">
          <h1 id="verify-heading">Verify your email</h1>
          <p role="alert" className="error">
            {error || 'This page needs the link from the verification email.'}
          </p>
          <p>Already verified? <Link to="/login">Log in</Link>. Otherwise, ask for a new link:</p>
          <ResendVerification />
        </section>
      </div>
    )
  }

  return (
    <div className="auth-page">
      <section className="auth-card" aria-labelledby="verify-heading">
        <h1 id="verify-heading">Verify your email</h1>
        <p role="status">Verifying your email and logging you in…</p>
      </section>
    </div>
  )
}
