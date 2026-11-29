// Versioned cookies contain ordinary RIDs; the names carry only public
// ordering metadata. A stale response cannot overwrite a newer version.
export const REFRESH_FAMILY_COOKIE = 'RIDFamily'
export const REFRESH_FAMILY_MAX_AGE_SECONDS = 30 * 24 * 60 * 60
const familyPattern = /^[a-f0-9]{64}$/
const versionPattern = /^RIDv_([a-f0-9]{64})_([0-9]{1,16})$/
type Cookies = Record<string, unknown>
export type RefreshCookieVersion = { name: string; family: string; generation: number; rid: string }

export function refreshCookieName(family: string, generation: number) {
  if (!familyPattern.test(family) || !Number.isSafeInteger(generation) || generation < 0)
    throw new TypeError('Invalid refresh cookie version')
  return 'RIDv_' + family + '_' + generation
}

export function refreshCookieVersions(cookies: Cookies): RefreshCookieVersion[] {
  return Object.entries(cookies).flatMap(([name, rid]) => {
    const match = versionPattern.exec(name)
    const family = match?.[1]
    const generation = match ? Number(match[2]) : -1
    return family && Number.isSafeInteger(generation) && typeof rid === 'string' && rid.length > 0 && rid.length <= 128
      ? [{ name, family, generation, rid }] : []
  })
}

// The login-only marker prevents a delayed response from a different login
// from choosing its family. Legacy sessions can use a matching primary RID
// or a signed token family hint. Database validation remains mandatory.
export function selectRefreshCookie(cookies: Cookies, tokenFamily?: string) {
  const versions = refreshCookieVersions(cookies)
  const primary = typeof cookies.RID === 'string' && cookies.RID.length <= 128 && cookies.RID ? cookies.RID : undefined
  const markerValue = cookies[REFRESH_FAMILY_COOKIE]
  const marker = typeof markerValue === 'string' && familyPattern.test(markerValue) ? markerValue : undefined
  const hint = tokenFamily && familyPattern.test(tokenFamily) ? tokenFamily : undefined
  const families = new Set(versions.map(version => version.family))
  const loneFamily = !primary && families.size === 1 ? versions[0]?.family : undefined
  const family = marker ?? hint ?? versions.find(version => version.rid === primary)?.family ?? loneFamily
  const latest = family ? versions.filter(version => version.family === family)
    .reduce<RefreshCookieVersion | undefined>((best, version) => !best || version.generation > best.generation ? version : best, undefined) : undefined
  const rid = latest?.rid ?? (marker ? undefined : primary)
  return { rid, version: latest, family, ambiguous: !rid && versions.length > 0 }
}
