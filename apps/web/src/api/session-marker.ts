import { jwtDecode } from 'jwt-decode'

// The marker is a UI hint, never proof of API authorization. Only explicit
// login changes the selected family; logout writes a family-specific tombstone.
export const SIGNED_OUT = 'otog-signed-out'
export const BROWSER_FAMILY = 'otog-family'
export const familySignOutName = (family: string) => SIGNED_OUT + '-' + family

export function isFamilySignedOut(cookies: Record<string, unknown>, family?: string) {
  return cookies[family ? familySignOutName(family) : SIGNED_OUT] === '1'
}

function browserCookies(): Record<string, string> {
  if (typeof document === 'undefined') return {}
  return Object.fromEntries(document.cookie.split(';').flatMap(part => {
    const i = part.indexOf('=')
    if (i < 0) return []
    return [[part.slice(0, i).trim(), part.slice(i + 1)]]
  }))
}

type LogoutBinding = { family: string } | { legacyJti: string }

export function logoutBinding(): LogoutBinding | undefined {
  const cookies = browserCookies()
  const family = cookies[BROWSER_FAMILY]
  if (family && /^[a-f0-9]{64}$/.test(family)) return { family }
  // Legacy sessions have no family marker. Bind to the exact access JTI;
  // the API checks that it belongs to the supplied RID before revocation.
  try {
    const { sid, jti } = jwtDecode<{ sid?: string; jti?: string }>(cookies.accessToken ?? '')
    if (sid && /^[a-f0-9]{64}$/.test(sid)) return { family: sid }
    if (jti && typeof jti === 'string' && jti.length <= 128) return { legacyJti: jti }
  } catch { /* no identifiable initiating login */ }
}

export function browserFamily(): string | undefined {
  const value = browserCookies()[BROWSER_FAMILY]
  return value && /^[a-f0-9]{64}$/.test(value) ? value : undefined
}

export function isBrowserSignedOut() {
  const binding = logoutBinding()
  return isFamilySignedOut(browserCookies(), binding && 'family' in binding ? binding.family : undefined)
}
