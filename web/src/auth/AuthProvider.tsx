import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ApiError, apiRequest, type Session, type User } from '../api'
import { AuthContext, type AuthContextValue, type RequestOptions } from './useAuth'

const STORAGE_KEY = 'opsflow.session'

// Turns the stored text back into a session. Anything that doesn't look like a real
// session (missing, corrupted, or from an old version) is treated as "logged out"
// rather than risking a crash.
function parseSession(raw: string | null): Session | null {
  try {
    if (!raw) return null
    const parsed: unknown = JSON.parse(raw)
    const session = parsed as Partial<Session> | null
    if (!session?.accessToken || !session.refreshToken || !session.user) return null
    return session as Session
  } catch {
    return null
  }
}

// Reads back whatever was saved earlier, so a reload or a new tab doesn't sign the user out.
function loadStoredSession(): Session | null {
  try {
    return parseSession(localStorage.getItem(STORAGE_KEY))
  } catch {
    return null
  }
}

function persistSession(session: Session | null) {
  try {
    if (session) localStorage.setItem(STORAGE_KEY, JSON.stringify(session))
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Storage can be unavailable (private browsing, quota, etc.); the session still
    // works for the rest of this visit, it just won't survive a reload.
  }
}

// Tokens are kept in localStorage, so every tab of the site shares one login: a reload,
// a new tab or a link from Teams or an email opens already logged in. Logging in or out
// in one tab updates the others (see the storage listener below). The server still
// checks every token on every request, so a stale or tampered value here is rejected
// there, not trusted blindly.
export function AuthProvider({ children }: { children: ReactNode }) {
  const [initialSession] = useState(loadStoredSession)
  const sessionRef = useRef<Session | null>(initialSession)
  const refreshInFlight = useRef<Promise<string> | null>(null)
  const [user, setUser] = useState<User | null>(initialSession?.user ?? null)
  const [signedOutOnPurpose, setSignedOutOnPurpose] = useState(false)

  const saveSession = useCallback((session: Session | null) => {
    sessionRef.current = session
    setUser(session ? session.user : null)
    if (session) setSignedOutOnPurpose(false)
    persistSession(session)
  }, [])

  // Another tab logged in, refreshed its tokens or logged out: follow it, so every tab
  // shows the same account. (The browser only sends this event to the *other* tabs.)
  useEffect(() => {
    function onStorage(event: StorageEvent) {
      if (event.key !== STORAGE_KEY && event.key !== null) return
      const session = parseSession(event.newValue)
      sessionRef.current = session
      setUser(session ? session.user : null)
      if (session) setSignedOutOnPurpose(false)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const login = useCallback(
    async (loginName: string, password: string) => {
      const session = await apiRequest<Session>('/api/auth/login', {
        method: 'POST',
        body: { login: loginName, password },
      })
      saveSession(session)
    },
    [saveSession],
  )

  // Verifying an email hands back a session too, so the new user is logged in straight away.
  const startSession = useCallback((session: Session) => saveSession(session), [saveSession])

  // Trades the refresh token for a new pair. On any failure the session is cleared,
  // so the user lands on the login page instead of looping.
  const refreshSession = useCallback((): Promise<string> => {
    if (refreshInFlight.current) return refreshInFlight.current
    const current = sessionRef.current
    if (!current) return Promise.reject(new ApiError(401, 'UNAUTHENTICATED', 'Please log in'))

    refreshInFlight.current = apiRequest<Session>('/api/auth/refresh', {
      method: 'POST',
      body: { refreshToken: current.refreshToken },
    })
      .then((session) => {
        saveSession(session)
        return session.accessToken
      })
      .catch((err) => {
        saveSession(null)
        throw err
      })
      .finally(() => {
        refreshInFlight.current = null
      })
    return refreshInFlight.current
  }, [saveSession])

  const authedRequest = useCallback(
    async <T,>(path: string, options: RequestOptions = {}): Promise<T> => {
      const current = sessionRef.current
      if (!current) throw new ApiError(401, 'UNAUTHENTICATED', 'Please log in')
      try {
        return await apiRequest<T>(path, { ...options, token: current.accessToken })
      } catch (err) {
        if (!(err instanceof ApiError) || err.status !== 401) throw err
      }
      // The access token was rejected: refresh once and retry once. No further retries.
      const newToken = await refreshSession()
      try {
        return await apiRequest<T>(path, { ...options, token: newToken })
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) saveSession(null)
        throw err
      }
    },
    [refreshSession, saveSession],
  )

  const logout = useCallback(async () => {
    try {
      await authedRequest('/api/auth/logout', { method: 'POST' })
    } catch {
      // Even if the server can't be reached, forget the tokens on this device.
    }
    saveSession(null)
    setSignedOutOnPurpose(true)
  }, [authedRequest, saveSession])

  const value = useMemo<AuthContextValue>(
    () => ({ user, signedOutOnPurpose, login, startSession, logout, authedRequest }),
    [user, signedOutOnPurpose, login, startSession, logout, authedRequest],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}
