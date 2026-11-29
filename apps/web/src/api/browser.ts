import { ClientArgs } from '@ts-rest/core'
import { z } from 'zod'
import FormDataAddon from 'wretch/addons/formData'

import { api } from '.'
import { getAccessToken, setAccessToken } from './auth'
import type { FetchLike } from 'wretch'
import { retrySessionRequest } from './session-retry'
import { recoverOrLogin } from './session-expiry'
import { loadBrowserSession } from './browser-session'

let refreshInFlight: Promise<string | null> | null = null
const refreshAccessToken = () => {
  if (!refreshInFlight) {
    refreshInFlight = loadBrowserSession()
      .then((session) => {
        if (!session) return null
        setAccessToken(session.accessToken)
        return session.accessToken
      })
      .catch((error) => {
        if (error.status !== 401 && error.status !== 403) throw error
        return null
      })
      .finally(() => { refreshInFlight = null })
  }
  return refreshInFlight
}

// Capture the credential at the actual fetch boundary. Retrying through
// Wretch's catcher would run authentication middleware again and could
// silently replace the original account with the current browser cookie.
export const sessionAuthMiddleware = (next: FetchLike): FetchLike => (url, opts) => {
  const original = getAccessToken()
  return retrySessionRequest(token => {
    const headers = new Headers(opts.headers)
    if (token) headers.set('Authorization', `Bearer ${token}`)
    else headers.delete('Authorization')
    return next(url, { ...opts, headers: Object.fromEntries(headers.entries()) })
  }, original, refreshAccessToken, recoverOrLogin)
}

export const client = api
  .middlewares([sessionAuthMiddleware])
  .addon(FormDataAddon)

export const clientArgs: ClientArgs = {
  baseUrl: '',
  jsonQuery: true,
  validateResponse: true,
  api: async ({
    path,
    method,
    headers,
    body,
    contentType,
    rawBody,
    route,
    validateResponse,
    fetchOptions,
  }) => {
    const fetcher =
      contentType === 'multipart/form-data'
        ? client.formData(rawBody as any)
        : client.body(body)
    return fetcher
      .options(fetchOptions ?? {})
      .headers(headers)
      .fetch(method, path)
      .res()
      .then(async (response) => {
        const json = await response.json()
        if (!validateResponse) {
          return {
            status: response.status,
            body: json,
            headers: response.headers,
          }
        }
        const schema = route.responses[response.status]
        if (!schema || !(schema instanceof z.ZodType)) {
          console.error("The route doesn't have zod parser")
          throw new Error("The route doesn't have zod parser")
        }
        const result = schema.safeParse(json)
        if (!result.success) {
          console.error('Client parsing failed', { cause: result.error })
          throw new Error('Client parsing failed')
        }
        return {
          status: response.status,
          body: result.data,
          headers: response.headers,
        }
      })
      .catch((error) => {
        return {
          status: error.status,
          body: error.json,
          headers: error.headers,
        }
      })
  },
}
