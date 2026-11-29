import type { Session } from 'next-auth'
import { browserFamily, isBrowserSignedOut } from './session-marker'
import { tokenIdentity } from './session-retry'

// getSession() folds transport failures into null. Keep an unavailable server
// distinct from an invalid session so a temporary outage cannot log users out.
export async function loadBrowserSession(): Promise<Session | null> {
  if (isBrowserSignedOut()) return null
  const response = await fetch('/api/auth/session', {
    credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(10000),
  })
  if (!response.ok) throw Object.assign(new Error('Session refresh is unavailable'), { status: response.status })
  const session = await response.json() as Session & { error?: string }
  if (isBrowserSignedOut() || session?.error === 'RefreshAccessTokenError') return null
  if (session?.error) throw new Error('Session refresh is unavailable')
  const family = browserFamily()
  if (session?.accessToken && family && tokenIdentity(session.accessToken)?.sid !== family)
    throw new Error('Session changed during refresh')
  return session?.accessToken ? session : null
}
