// import GoogleProvider from 'next-auth/providers/google'
import * as cookie from 'cookie'
import { createHash, timingSafeEqual } from 'node:crypto'
import { JwtPayload, jwtDecode } from 'jwt-decode'
import { NextApiRequest, NextApiResponse } from 'next'
import NextAuth from 'next-auth'
import type { NextAuthOptions } from 'next-auth'
import { encode, decode } from 'next-auth/jwt'
import CredentialsProvider from 'next-auth/providers/credentials'
import { WretchResponse } from 'wretch'

import { LoginResponse, UserSchema, REFRESH_FAMILY_COOKIE, REFRESH_FAMILY_MAX_AGE_SECONDS, refreshCookieName, refreshCookieVersions, selectRefreshCookie } from '@otog/contract'

import { api, secure } from '../../../api'
import { environment } from '../../../env'
import { loginProviderError } from '../../../api/login-feedback'
import { authProxyHeaders } from '../../../api/auth-proxy'
import { RefreshSessions } from '../../../api/refresh-session'
import { BROWSER_FAMILY, SIGNED_OUT, familySignOutName, isFamilySignedOut } from '../../../api/session-marker'

const refreshSessions = new RefreshSessions<{ body: LoginResponse; setCookie: string }>()
type VersionedClaims = JwtPayload & { sid?: string; rg?: number }
const anchorName = (family: string) => 'otog-login-' + family

async function readLoginAnchor(context: ServerContext, family: string) {
  const encrypted = context.req.cookies[anchorName(family)]
  const secret = environment.NEXTAUTH_SECRET
  if (!encrypted || !secret) return null
  try {
    const anchor = await decode({ token: encrypted, secret })
    if (!anchor || typeof anchor.accessToken !== 'string' ||
        jwtDecode<VersionedClaims>(anchor.accessToken).sid !== family) return null
    return anchor
  } catch { return null }
}

// Reuse the API RID's HttpOnly, domain, path, Secure and expiry attributes.
// Delete only versions older than the one this response actually contains.
function versionedCookies(setCookie: string, accessToken: string, requestCookies: ServerContext['req']['cookies'], login = false) {
  const { sid, rg } = jwtDecode<VersionedClaims>(accessToken)
  if (typeof sid !== 'string' || !/^[a-f0-9]{64}$/.test(sid) || typeof rg !== 'number' || !Number.isSafeInteger(rg) || rg < 0)
    return [] // Legacy API response.
  const name = refreshCookieName(sid, rg)
  if (!setCookie.startsWith('RID=')) throw new TypeError('Invalid RID cookie')
  const scope = setCookie.split(';').slice(1).filter(part => !/^\s*(?:expires|max-age)=/i.test(part)).map(part => ';' + part).join('')
  return [
    setCookie.replace(/^RID=/, name + '='),
    ...(login ? [REFRESH_FAMILY_COOKIE + '=' + sid + scope + '; Max-Age=' + REFRESH_FAMILY_MAX_AGE_SECONDS] : []),
    ...refreshCookieVersions(requestCookies)
      .filter(old => login ? old.name !== name : old.family === sid && old.generation < rg)
      .map(old => old.name + '=' + scope + '; Max-Age=0'),
  ]
}

// Only login and sign-out modify this independent browser marker. A delayed
// refresh can overwrite auth cookies but cannot clear a completed sign-out.
const signedOutCookie = (signedOut: boolean) => cookie.serialize(SIGNED_OUT, signedOut ? '1' : '', {
  secure, sameSite: 'lax', path: '/', maxAge: signedOut ? 30 * 24 * 60 * 60 : 0,
})

interface ServerContext {
  req: {
    headers?: Record<string, string | string[] | undefined>
    socket?: { remoteAddress?: string }
    cookies: Partial<{
      [key: string]: string
    }>
  }
  res: {
    setHeader(
      name: string,
      value: number | string | ReadonlyArray<string>
    ): void
  }
}

class MissingRefreshSession extends Error {}

async function revokeRefreshSession(serverContext: ServerContext, binding: { family: string } | { legacyJti: string }) {
  const selected = selectRefreshCookie(serverContext.req.cookies)
  if (selected.ambiguous) throw new Error('Cannot identify session to revoke')
  const rid = selected.rid
  if (!rid) {
    // Idempotent repeat of a previously confirmed sign-out is safe.
    if (isFamilySignedOut(serverContext.req.cookies, selected.family)) return []
    throw new Error('No bound session to revoke')
  }
  const response = await api.options({ signal: AbortSignal.timeout(10000) })
    .headers({ cookie: cookie.serialize('RID', rid) })
    .post(binding, '/auth/logout').res()
  return response.headers.getSetCookie()
}

export function getAuthOptions(serverContext: ServerContext) {
  // NextAuth does not invoke jwt() at all without a session cookie. A
  // delayed failure can remove that cookie; the independently encrypted
  // selected login anchor is a valid NextAuth token and can restore it.
  const family = selectRefreshCookie(serverContext.req.cookies).family
  const sessionName = environment.NEXTAUTH_URL?.startsWith('https://')
    ? '__Secure-next-auth.session-token' : 'next-auth.session-token'
  const anchor = family && serverContext.req.cookies[anchorName(family)]
  if (anchor && !isFamilySignedOut(serverContext.req.cookies, family) &&
      !Object.keys(serverContext.req.cookies).some(name => name === sessionName || name.startsWith(sessionName + '.')))
    serverContext.req.cookies[sessionName] = anchor

  async function forwardSetCookie(response: WretchResponse) {
    const setCookie = response.headers.getSetCookie().find(value => value.startsWith('RID='))
    if (!setCookie) {
      throw new TypeError('No set-cookie')
    }
    const json: LoginResponse = await response.json()
    // console.info('setAccessToken on server', {
    //   accessToken: json.accessToken,
    //   setCookie,
    // })
    const { sid } = jwtDecode<VersionedClaims>(json.accessToken)
    const secret = environment.NEXTAUTH_SECRET
    const anchors: string[] = []
    if (sid && /^[a-f0-9]{64}$/.test(sid) && secret) {
      const encrypted = await encode({ token: { ...json }, secret, maxAge: REFRESH_FAMILY_MAX_AGE_SECONDS })
      anchors.push(cookie.serialize(BROWSER_FAMILY, sid, {
        secure, sameSite: 'lax', path: '/', maxAge: REFRESH_FAMILY_MAX_AGE_SECONDS,
      }))
      anchors.push(cookie.serialize(anchorName(sid), encrypted, {
        httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: REFRESH_FAMILY_MAX_AGE_SECONDS,
      }))
      for (const name of Object.keys(serverContext.req.cookies))
        if ((/^otog-login-[a-f0-9]{64}$/.test(name) && name !== anchorName(sid)) ||
            /^otog-signed-out-[a-f0-9]{64}$/.test(name))
          anchors.push(cookie.serialize(name, '', { httpOnly: true, secure, sameSite: 'lax', path: '/', maxAge: 0 }))
    }
    serverContext.res.setHeader('set-cookie', [
      setCookie, ...anchors,
      ...versionedCookies(setCookie, json.accessToken, serverContext.req.cookies, true),
      signedOutCookie(false),
      cookie.serialize('accessToken', json.accessToken, {
        secure: secure,
        path: '/',
        sameSite: 'lax',
      }),
    ])
    return json
  }

  async function refreshAccessToken(accessToken: string, family?: string) {
    const RID = selectRefreshCookie(serverContext.req.cookies, family).rid
    if (!RID) {
      throw new MissingRefreshSession('No RID')
    }
    // Do not reuse a cached successful rotation: it may have been revoked.
    // The database is the authority for concurrent and retried refreshes.
    const result = await refreshSessions.run(RID, accessToken, () => api
      .options({ signal: AbortSignal.timeout(10000) })
      .auth(`Bearer ${accessToken}`)
      .headers({
        cookie: cookie.serialize('RID', RID),
      })
      .get('/auth/refresh/token')
      .res(async response => {
        const setCookie = response.headers.getSetCookie().find(value => value.startsWith('RID='))
        if (!setCookie) throw new TypeError('No set-cookie')
        return { body: await response.json() as LoginResponse, setCookie }
      }))
    serverContext.res.setHeader('set-cookie', [result.setCookie,
      ...versionedCookies(result.setCookie, result.body.accessToken, serverContext.req.cookies),
      cookie.serialize('accessToken', result.body.accessToken, {
      secure, path: '/', sameSite: 'lax',
    })])
    return result.body
  }

  const authOptions: NextAuthOptions = {
    secret: environment.NEXTAUTH_SECRET,
    pages: {
      signIn: '/login',
    },
    providers: [
      // GoogleProvider({
      //   clientId: process.env.GOOGLE_CLIENT_ID as string,
      //   clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
      // }),
      CredentialsProvider({
        id: 'otog',
        name: 'OTOG',
        credentials: {
          // accessToken: { label: 'accessToken', type: 'text' },
          username: { label: 'Username', type: 'text' },
          password: { label: 'Password', type: 'password' },
        },
        async authorize(credentials) {
          try {
            return await api
              .options({ signal: AbortSignal.timeout(35000) })
              .url('/auth/login')
              .headers(authProxyHeaders(serverContext.req))
              .post(credentials)
              .res(forwardSetCookie)
          } catch (error) {
            const code = loginProviderError(error)
            if (code === 'CredentialsSignin') return null
            throw new Error(code)
          }
        },
      }),
    ],
    callbacks: {
      async session({ session, token }) {
        // console.log('session', session, token)
        return { ...session, ...token }
      },
      async jwt({ token, user, account }) {
        if (account?.provider === 'otog') {
          return { ...token, ...user, error: undefined }
        }
        const family = selectRefreshCookie(serverContext.req.cookies).family
        if (isFamilySignedOut(serverContext.req.cookies, family))
          return { error: 'RefreshAccessTokenError' }
        if (family) {
          // A delayed session response from another login may replace the
          // ordinary NextAuth cookie. Recover only the selected login's
          // independently encrypted anchor, never submit a cross-family pair.
          let tokenFamily: string | undefined
          try {
            if (typeof token.accessToken === 'string')
              tokenFamily = jwtDecode<VersionedClaims>(token.accessToken).sid
          } catch { /* malformed snapshot */ }
          if (tokenFamily !== family && serverContext.req.cookies[anchorName(family)]) {
            const anchor = await readLoginAnchor(serverContext, family)
            if (!anchor) return { error: 'RefreshAccessTokenError' }
            token = anchor
          } else if (tokenFamily && tokenFamily !== family) {
            return { error: 'RefreshAccessTokenError' }
          }
        }
        if (token.accessToken) {
          const accessToken = token.accessToken as string
          let claims: VersionedClaims
          try {
            claims = jwtDecode<VersionedClaims>(accessToken)
            if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) throw new TypeError('No expiry')
          } catch {
            return { ...token, error: 'RefreshAccessTokenError' }
          }
          const selected = selectRefreshCookie(serverContext.req.cookies, claims.sid)
          const newer = !!selected.version && (!claims.sid || claims.sid === selected.version.family) &&
            (typeof claims.rg !== 'number' || selected.version.generation > claims.rg)
          // A stale JWT can still be unexpired. Heal it when a newer RID is
          // present, including after a web process restart.
          if (newer || claims.exp! * 1000 <= Date.now()) {
            try {
              const result = await refreshAccessToken(accessToken, claims.sid)
              return { ...token, ...result, error: undefined }
            } catch (error) {
              const status = (error as { status?: number })?.status
              return {
                ...token,
                error: error instanceof MissingRefreshSession || status === 401 || status === 403
                  ? 'RefreshAccessTokenError' : 'RefreshAccessTokenUnavailable',
              }
            }
          }
          // An unexpired JWT is not proof of an active session. Confirm
          // its JTI against the API before returning authenticated state.
          // This is read-only, unlike refreshing with a still-current RID.
          try {
            await api.options({ signal: AbortSignal.timeout(5000) })
              .auth(`Bearer ${accessToken}`).get('/auth/session').res()
            return { ...token, error: undefined }
          } catch (error) {
            const status = (error as { status?: number })?.status
            return { ...token, error: status === 401 || status === 403
              ? 'RefreshAccessTokenError' : 'RefreshAccessTokenUnavailable' }
          }
        }
        return token
      },
    },
    // Explicit sign-out is handled below, with binding and CSRF checks.
    // Do not let an unbound NextAuth event revoke the current browser login.
  }
  return authOptions
}

export default async function auth(req: NextApiRequest, res: NextApiResponse) {
  const authOptions = getAuthOptions({ req, res })
  // NextAuth emits no signOut event when its own session cookie has expired or
  // is absent. Validate its signed double-submit token before revoking RID in
  // that case too. Keep this contract covered against the installed NextAuth.
  const csrfName = environment.NEXTAUTH_URL?.startsWith('https://')
    ? '__Host-next-auth.csrf-token' : 'next-auth.csrf-token'
  const [csrf, hash] = (req.cookies[csrfName] ?? '').split('|')
  const validSignout = req.method === 'POST' && req.query.nextauth?.[0] === 'signout'
    && typeof csrf === 'string' && csrf.length > 0 && csrf === req.body?.csrfToken
    && typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash) && !!authOptions.secret
    && timingSafeEqual(Buffer.from(hash, 'hex'), createHash('sha256').update(csrf + authOptions.secret).digest())
  if (req.method === 'POST' && req.query.nextauth?.[0] === 'signout') {
    if (!validSignout) return res.status(403).json({ error: 'Invalid sign-out CSRF token.' })
    const selected = selectRefreshCookie(req.cookies)
    const expectedFamily = req.body?.family
    const legacyJti = req.body?.legacyJti
    let binding: { family: string } | { legacyJti: string }
    if (typeof expectedFamily === 'string' && /^[a-f0-9]{64}$/.test(expectedFamily) &&
        legacyJti === undefined && selected.family === expectedFamily) {
      binding = { family: expectedFamily }
    } else if (expectedFamily === undefined && !selected.family &&
        typeof legacyJti === 'string' && legacyJti.length > 0 && legacyJti.length <= 128) {
      // Legacy binding is checked against the current cookie snapshot here
      // and the RID's actual database row in the API transaction.
      let currentJti: string | undefined
      try { currentJti = jwtDecode<JwtPayload>(req.cookies.accessToken ?? '').jti } catch { /* invalid */ }
      if (currentJti !== legacyJti) return res.status(409).json({ error: 'Session changed; sign-out cancelled.' })
      binding = { legacyJti }
    } else {
      return res.status(409).json({ error: 'Session changed; sign-out cancelled.' })
    }
    let revokedCookies: string[]
    try {
      revokedCookies = await revokeRefreshSession({ req, res }, binding)
    } catch {
      return res.status(503).json({ error: 'Session revocation unavailable; retry sign-out.' })
    }
    const family = 'family' in binding ? binding.family : undefined
    const versionNames = family ? refreshCookieVersions(req.cookies)
      .filter(version => version.family === family).map(version => version.name) : []
    const ridClear = revokedCookies.find(value => value.startsWith('RID='))
    const versionClears = ridClear ? versionNames.map(name => ridClear.replace(/^RID=/, name + '=')) : []
    const localNames = family ? [...versionNames, anchorName(family)] : []
    // A sign-out response can arrive after another login. Never emit a
    // deletion for a shared cookie or a global marker for a versioned login.
    // NextAuth's default sign-out handler clears shared cookies, so return
    // its expected JSON response ourselves after successful revocation.
    res.setHeader('Cache-Control', 'private, no-store')
    res.setHeader('Set-Cookie', [...versionClears, ...localNames.map(name => cookie.serialize(name, '', {
      path: '/', secure, sameSite: 'lax', httpOnly: true, maxAge: 0,
    })), family ? cookie.serialize(familySignOutName(family), '1', {
      path: '/', secure, sameSite: 'lax', maxAge: REFRESH_FAMILY_MAX_AGE_SECONDS,
    }) : signedOutCookie(true)])
    return res.status(200).json({ url: new URL('/login', environment.NEXTAUTH_URL).href })
  }
  return await NextAuth(req, res, authOptions)
}

export type AccessTokenPayload = UserSchema
export function getUserData(accessToken: string): AccessTokenPayload {
  const { id, username, showName, role, rating, showInLeaderboard } = jwtDecode<
    AccessTokenPayload & JwtPayload
  >(accessToken)
  return { id, username, showName, role, rating, showInLeaderboard: showInLeaderboard ?? true }
}
