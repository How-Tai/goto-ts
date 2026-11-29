import { BadRequestException, ConflictException } from '@nestjs/common'
import { NotificationClient } from '@otog/database'
import { environment } from '../env'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { resolve } from 'node:path'

let active = 0

// A dedicated PostgreSQL connection keeps the session lock for the whole file
// operation, including after HTTP cancellation. An interactive transaction's
// timeout could otherwise release its lock while filesystem promises continue.
export async function withProblemFilesLock<T>(problemId: number, operation: () => Promise<T>): Promise<T> {
  return withProblemFilesLocks([problemId], operation)
}

// Acquire all IDs on one connection, in ascending order, without nested
// connections or a gap between source and destination file operations.
export async function withProblemFilesLocks<T>(problemIds: readonly number[], operation: () => Promise<T>): Promise<T> {
  if (!problemIds.length || problemIds.some(id => !Number.isSafeInteger(id) || id < 1 || id > 2147483647)) throw new Error('Invalid problem ID')
  const ids = [...new Set(problemIds)].sort((a, b) => a - b)
  if (active >= 4) throw new ConflictException('Problem storage is busy. Try again shortly.')
  const client = new NotificationClient({ connectionString: environment.DATABASE_URL, connectionTimeoutMillis: 5000 })
  let lostConnection: Error | undefined
  client.on('error', error => { lostConnection = error })
  active++
  try {
    await client.connect()
    await client.query("SET statement_timeout = '10s'")
    await client.query("SET lock_timeout = '5s'")
    for (const id of ids) await client.query('SELECT pg_advisory_lock($1,$2)', [140132, id])
    if (lostConnection) throw lostConnection
    const result = await operation()
    if (lostConnection) throw lostConnection
    return result
  } finally {
    // Disconnect rather than returning a session-locked connection to a pool.
    try { await client.end() } finally { active-- }
  }
}

// Linux production snapshots open through one pinned directory generation.
// Even losing the DB connection cannot make a copy reopen the replacement dir.
export async function withPinnedProblemDirectory<T>(problemId: number, operation: (base: string) => Promise<T>): Promise<T> {
  const published = resolve('source', String(problemId))
  if (process.platform !== 'linux') return operation(published)
  const directory = await open(published, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT')
      throw new BadRequestException('Upload the CF problem testcase ZIP before validating its contest bundle.')
    throw error
  })
  try {
    return await operation(`/proc/self/fd/${directory.fd}`)
  } finally {
    await directory.close()
  }
}
