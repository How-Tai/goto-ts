import { jwtDecode } from 'jwt-decode'

type Identity = { id: number; sid?: string; rg?: number }

export function tokenIdentity(token: string | null | undefined): Identity | null {
  if (!token) return null
  try {
    const { id, sid, rg } = jwtDecode<Identity>(token)
    if (!Number.isSafeInteger(id) || id < 1) return null
    return {
      id,
      sid: typeof sid === 'string' && /^[a-f0-9]{64}$/.test(sid) ? sid : undefined,
      rg: typeof rg === 'number' && Number.isSafeInteger(rg) ? rg : undefined,
    }
  } catch { return null }
}

// The API verifies signatures. These decoded claims are used ONLY to
// restrict retries, never to establish authorization. Legacy tokens have
// no family binding: do not automatically replay their requests.
export function sameSessionFamily(original: string | null, replacement: string): boolean {
  const before = tokenIdentity(original), after = tokenIdentity(replacement)
  return !!before?.sid && !!after?.sid && before.id === after.id && before.sid === after.sid
}

export async function retrySessionRequest(
  send: (token: string | null) => Promise<Response>,
  original: string | null,
  recover: () => Promise<string | null>,
  onUnauthorized: () => Promise<unknown>,
): Promise<Response> {
  const response = await send(original)
  if (response.status !== 401) return response
  const replacement = await recover()
  if (replacement && replacement !== original && sameSessionFamily(original, replacement)) {
    const retried = await send(replacement) // Pin the verified token; never reread mutable cookies.
    if (retried.status === 401) await onUnauthorized()
    return retried
  }
  await onUnauthorized()
  return response
}
