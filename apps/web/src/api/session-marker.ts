// This cookie is a browser-local sign-out marker, not an authentication
// credential. The API independently verifies session revocation.
export const SIGNED_OUT = 'otog-signed-out'

export function isBrowserSignedOut() {
  return typeof document !== 'undefined' &&
    document.cookie.split(';').some(value => value.trim() === SIGNED_OUT + '=1')
}

export const BROWSER_FAMILY = 'otog-family'

export function browserFamily(): string | undefined {
  if (typeof document === 'undefined') return undefined
  const value = document.cookie.split(';').map(part => part.trim())
    .find(part => part.startsWith(BROWSER_FAMILY + '='))?.slice(BROWSER_FAMILY.length + 1)
  return value && /^[a-f0-9]{64}$/.test(value) ? value : undefined
}
