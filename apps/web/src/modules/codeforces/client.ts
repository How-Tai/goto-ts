import { getAccessToken, setAccessToken } from '../../api/auth'
import { loadBrowserSession } from '../../api/browser-session'
import { redirectToLogin } from '../../api/session-expiry'
import { environment } from '../../env'

export async function cfApi<T = any>(
  path: string,
  body?: unknown,
  signal?: AbortSignal
): Promise<T> {
  const send = (token: string | null) => fetch(
    `${environment.API_HOST.replace(/\/$/, '')}/codeforces${path}`,
    {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'include',
      signal,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined || body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
    }
  )
  let response = await send(getAccessToken())
  if (response.status === 401) {
    // A late browser response may contain an unexpired but consumed access
    // token. Recover through NextAuth before treating 401 as sign-out.
    const session = await loadBrowserSession()
    if (session?.accessToken) {
      setAccessToken(session.accessToken)
      response = await send(getAccessToken())
    }
    if (response.status === 401) {
      const signedOut = await redirectToLogin()
      throw new Error(signedOut ? 'Please log in again.' : 'Session sign-out could not be confirmed. Please retry.')
    }
  }
  const data = await response
    .json()
    .catch(() => ({ message: 'The server could not complete this request.' }))
  if (!response.ok)
    throw new Error(
      Array.isArray(data.message)
        ? data.message.join('; ')
        : data.message || `Request failed (${response.status})`
    )
  return data
}
export const field =
  'w-full rounded-md border border-border bg-background px-3 py-2 text-sm'
export const button =
  'inline-flex items-center justify-center rounded-md border border-border bg-background px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50 disabled:cursor-not-allowed'
export const primary =
  button + ' bg-primary text-primary-foreground hover:opacity-90'
export const panel = 'rounded-lg border border-border bg-card p-5 shadow-sm'
