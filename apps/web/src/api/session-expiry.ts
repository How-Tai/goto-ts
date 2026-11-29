import { clearAccessToken } from './auth'
import { loadBrowserSession } from './browser-session'

let logoutInFlight: Promise<boolean> | null = null

// Authentication errors can be delayed. Recheck the browser's current
// cookies rather than revoke whichever session happens to be current.
// If still invalid, navigate to login without deleting any credentials.
export async function recoverOrLogin(failedToken?: string | null): Promise<boolean> {
  if (typeof window === 'undefined') return false
  try {
    // This endpoint now authoritatively checks unexpired API credentials.
    // A revoked JWT returns null, not a misleading authenticated session.
    const session = await loadBrowserSession()
    if (session?.accessToken) {
      // A valid but unchanged token may have received a resource-specific
      // 401. Reloading with it would loop; let that request report its error.
      if (failedToken === undefined || session.accessToken !== failedToken) window.location.reload()
      return true
    }
    if (window.location.pathname !== '/login') window.location.replace('/login')
  } catch { /* transient failure: leave current credentials untouched */ }
  return false
}

export function redirectToLogin(): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false)
  if (!logoutInFlight) {
    logoutInFlight = (async () => {
      const csrfResponse = await fetch('/api/auth/csrf', { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(10000) })
      if (!csrfResponse.ok) throw new Error('Sign-out unavailable')
      const { csrfToken } = await csrfResponse.json()
      if (typeof csrfToken !== 'string' || !csrfToken) throw new Error('Sign-out unavailable')
      // One authoritative request. Unlike NextAuth's client helper, check
      // the HTTP status as well as the body before reporting success.
      const response = await fetch('/api/auth/signout', {
        method: 'POST', credentials: 'same-origin', signal: AbortSignal.timeout(15000),
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ csrfToken, callbackUrl: window.location.origin + '/login', json: 'true' }),
      })
      if (!response.ok) throw new Error('Sign-out unavailable')
      const result = await response.json()
      if (result.error || typeof result.url !== 'string' ||
          new URL(result.url, window.location.origin).href !== window.location.origin + '/login')
        throw new Error('Sign-out unavailable')
      clearAccessToken()
      if (window.location.pathname !== '/login') window.location.replace('/login')
      return true
    })().catch(() => {
      // Preserve the current local session and let the user retry.
      window.alert('Sign-out could not be confirmed. Please try again.')
      return false
    }).finally(() => { logoutInFlight = null })
  }
  return logoutInFlight
}
