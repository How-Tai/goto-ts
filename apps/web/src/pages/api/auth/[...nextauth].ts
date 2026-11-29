// import GoogleProvider from 'next-auth/providers/google'
import * as cookie from 'cookie'
import { createHash, timingSafeEqual } from 'node:crypto'
import { JwtPayload, jwtDecode } from 'jwt-decode'
import { NextApiRequest, NextApiResponse } from 'next'
import NextAuth from 'next-auth'
import type { NextAuthOptions } from 'next-auth'
import CredentialsProvider from 'next-auth/providers/credentials'
import { WretchResponse } from 'wretch'

import { LoginResponse, UserSchema } from '@otog/contract'

import { api, secure } from '../../../api'
import { environment } from '../../../env'
import { loginProviderError } from '../../../api/login-feedback'
import { authProxyHeaders } from '../../../api/auth-proxy'
import { RefreshSessions } from '../../../api/refresh-session'

const refreshSessions = new RefreshSessions<{ body: LoginResponse; setCookie: string }>()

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

async function revokeRefreshSession(serverContext: ServerContext) {
  const rid = serverContext.req.cookies.RID
  if (!rid) return []
  try {
    const response = await api.options({ signal: AbortSignal.timeout(3000) })
      .headers({ cookie: cookie.serialize('RID', rid) })
      .post({}, '/auth/logout').res()
    return response.headers.getSetCookie()
  } catch {
    console.error('Server session revocation failed during sign-out')
    return []
  }
}

export function getAuthOptions(serverContext: ServerContext) {
  async function forwardSetCookie(response: WretchResponse) {
    const setCookie = response.headers.get('set-cookie')
    if (!setCookie) {
      throw new TypeError('No set-cookie')
    }
    const json: LoginResponse = await response.json()
    // console.info('setAccessToken on server', {
    //   accessToken: json.accessToken,
    //   setCookie,
    // })
    serverContext.res.setHeader('set-cookie', [
      setCookie,
      cookie.serialize('accessToken', json.accessToken, {
        secure: secure,
        path: '/',
        sameSite: 'lax',
      }),
    ])
    return json
  }

  async function refreshAccessToken(accessToken: string) {
    const RID = serverContext.req.cookies['RID']
    if (!RID) {
      throw new MissingRefreshSession('No RID')
    }
    const result = await refreshSessions.run(RID, accessToken, () => api
      .options({ signal: AbortSignal.timeout(10000) })
      .auth(`Bearer ${accessToken}`)
      .headers({
        cookie: cookie.serialize('RID', RID, {
          httpOnly: true,
          secure: secure,
        }),
      })
      .get('/auth/refresh/token')
      .res(async response => {
        const setCookie = response.headers.get('set-cookie')
        if (!setCookie) throw new TypeError('No set-cookie')
        return { body: await response.json() as LoginResponse, setCookie }
      }), result => {
        const rotatedRid = cookie.parse(result.setCookie).RID
        return rotatedRid ? [{ rid: rotatedRid, accessToken }] : []
      })
    serverContext.res.setHeader('set-cookie', [result.setCookie, cookie.serialize('accessToken', result.body.accessToken, {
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
        if (token.error === 'RefreshAccessTokenError') return token
        if (token.accessToken) {
          const accessToken = token.accessToken as string
          let exp: number | undefined
          try {
            exp = jwtDecode<JwtPayload>(accessToken).exp
            if (typeof exp !== 'number' || !Number.isFinite(exp)) throw new TypeError('No expiry')
          } catch {
            return { ...token, error: 'RefreshAccessTokenError' }
          }
          if (exp * 1000 <= Date.now()) {
            try {
              const result = await refreshAccessToken(accessToken)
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
        }
        return token
      },
    },
    events: {
      async signOut() {
        await revokeRefreshSession(serverContext)
      },
    },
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
  if (validSignout) {
    const revokedCookies = await revokeRefreshSession({ req, res })
    authOptions.events = {} // Already revoked; do not issue a second request.
    res.setHeader('Set-Cookie', [...revokedCookies, ...['RID', 'accessToken'].map(name => cookie.serialize(name, '', {
      path: '/', secure, sameSite: 'lax', httpOnly: name === 'RID', maxAge: 0,
    }))])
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
