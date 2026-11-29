import Cookie from 'js-cookie'
import { FetchLike } from 'wretch'

import { secure } from '.'
import { isServer } from '../env'
import { browserFamily, isBrowserSignedOut } from './session-marker'
import { tokenIdentity } from './session-retry'

export const ACCESS_TOKEN = 'accessToken'

export const getAccessToken = (): string | null => {
  if (isServer) {
    throw new Error('Cannot get accessToken on server')
  }
  if (isBrowserSignedOut()) return null
  const token = Cookie.get(ACCESS_TOKEN) || null
  const family = browserFamily()
  return family && tokenIdentity(token)?.sid !== family ? null : token
}
export const setAccessToken = (token: string | null) => {
  if (isServer) {
    throw new Error('Cannot set accessToken on server')
  }
  if (token === null || isBrowserSignedOut()) {
    clearAccessToken()
    return
  }
  const identity = tokenIdentity(token)
  const family = browserFamily()
  if (family && identity?.sid !== family) return
  const previous = tokenIdentity(Cookie.get(ACCESS_TOKEN))
  if (identity?.sid && previous?.sid === identity.sid && previous.id === identity.id &&
      typeof previous.rg === 'number' && typeof identity.rg === 'number' && previous.rg > identity.rg) return
  Cookie.set(ACCESS_TOKEN, token, { secure, path: '/', sameSite: 'lax' })
}
export const clearAccessToken = () => {
  if (isServer) {
    throw new Error('Cannot remove accessToken on server')
  }
  Cookie.remove(ACCESS_TOKEN)
}

export const authMiddleware =
  (next: FetchLike): FetchLike =>
  (url, opts) => {
    const token = getAccessToken()
    if (token) {
      return next(url, {
        ...opts,
        headers: {
          ...(opts.headers || {}),
          Authorization: `Bearer ${token}`,
        },
      })
    }
    return next(url, opts)
  }
