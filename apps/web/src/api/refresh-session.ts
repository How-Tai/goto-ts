import { createHash } from 'node:crypto'

// Only coalesce requests while the API call is in flight. A completed result
// must never bypass the API's durable revocation and recovery checks.
export class RefreshSessions<T> {
  private readonly entries = new Map<string, Promise<T>>()
  constructor(private readonly maximum = 256) {}

  run(rid: string, accessToken: string, refresh: () => Promise<T>): Promise<T> {
    const key = createHash('sha256').update(JSON.stringify([rid, accessToken])).digest('hex')
    const existing = this.entries.get(key)
    if (existing) return existing
    if (this.entries.size >= this.maximum)
      return Promise.reject(new Error('Session refresh is busy'))
    const entry = Promise.resolve().then(refresh).finally(() => {
      this.entries.delete(key)
    })
    this.entries.set(key, entry)
    return entry
  }
}
