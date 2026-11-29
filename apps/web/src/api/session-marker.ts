// This cookie is a browser-local sign-out marker, not an authentication
// credential. The API independently verifies session revocation.
export const SIGNED_OUT = 'otog-signed-out'

export function isBrowserSignedOut() {
  return typeof document !== 'undefined' &&
    document.cookie.split(';').some(value => value.trim() === SIGNED_OUT + '=1')
}
