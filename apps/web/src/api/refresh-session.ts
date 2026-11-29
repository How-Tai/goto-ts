import { createHash } from 'node:crypto'

// One Node web process owns browser and SSR refreshes. Retain successful results
// briefly so overlapping tabs with the consumed RID receive the same rotation.
export class RefreshSessions<T> {
  private readonly entries = new Map<string, { until: number; result: Promise<T> }>()
  constructor(private readonly maximum = 256, private readonly graceMs = 10000, private readonly now = Date.now) {}

  private key(rid: string, accessToken: string) {
    return createHash('sha256').update(JSON.stringify([rid, accessToken])).digest('hex')
  }

  run(rid: string, accessToken: string, refresh: () => Promise<T>, aliases?: (value: T) => Array<{ rid: string; accessToken: string }>): Promise<T> {
    const key = this.key(rid, accessToken)
    for (const [key, entry] of this.entries) if (entry.until <= this.now()) this.entries.delete(key)
    const existing = this.entries.get(key)
    if (existing) return existing.result
    // Never evict an in-flight rotation and start a second one for its RID.
    if (this.entries.size >= this.maximum) return Promise.reject(new Error('Session refresh is busy'))
    const entry = { until: Infinity, result: Promise.resolve().then(refresh) }
    this.entries.set(key, entry)
    entry.result = entry.result.then(value => {
      entry.until = this.now() + this.graceMs
      // An older page response can overwrite the NextAuth cookie after another
      // response has rotated RID. Heal that mixed pair without consuming RID
      // again. Aliases share the same expiry and the same bounded entry budget.
      for (const alias of aliases?.(value) ?? []) {
        const key = this.key(alias.rid, alias.accessToken)
        if (!this.entries.has(key) && this.entries.size < this.maximum) this.entries.set(key, entry)
      }
      return value
    }, error => {
      if (this.entries.get(key) === entry) this.entries.delete(key)
      throw error
    })
    return entry.result
  }
}
