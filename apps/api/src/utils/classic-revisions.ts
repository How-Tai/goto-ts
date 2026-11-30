import { ConflictException } from '@nestjs/common'
import { Prisma } from '@otog/database'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { PrismaService } from '../core/database/prisma.service'
import type { UploadedFilesObject } from '../modules/problem/dto/problem.dto'
import { withStagedTestcases } from './file.util'
import { setProblemPdfTitle } from './pdf-title.util'
import { classicSourcePath, statementFiles } from './problem-statement'
import { validateClassicContents } from './classic-validation'

const TOKEN = /^[a-f0-9]{32}$/
const idToken = () => randomUUID().replaceAll('-', '')

type Revision = {
  classicRevision: string | null
  testcaseGeneration: string | null
  statementGeneration: string | null
}

// Flush contents and directory entries before making a generation visible
// through a committed database pointer. Production uses Linux local volumes.
async function syncPath(path: string, directory = false) {
  if (directory && process.platform === 'win32') return
  const handle = await open(path, constants.O_RDONLY | (directory ? constants.O_DIRECTORY : 0))
  try { await handle.sync() } finally { await handle.close() }
}

async function syncTree(path: string) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const file = join(path, entry.name)
    if (entry.isDirectory()) await syncTree(file)
    else if (entry.isFile()) await syncPath(file)
    else throw new Error('Unexpected non-regular staged file.')
  }
  await syncPath(path, true)
}

async function install(stage: string, target: string) {
  await mkdir(dirname(target), { recursive: true, mode: 0o770 })
  const exists = await lstat(target).then(() => true, error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  })
  if (exists) throw new Error('Generation already exists.')
  await rename(stage, target)
  // The unique target is never modified, exchanged, or reused.
  for (let directory = dirname(target), i = 0; i < 3; i++, directory = dirname(directory))
    await syncPath(directory, true)
}

async function stageStatements(id: number, previous: Revision | null, files: UploadedFilesObject, token: string) {
  const uploads = [files?.pdfTh?.[0], files?.pdfEn?.[0], files?.pdf?.[0]]
  if (!uploads.some(Boolean)) return undefined
  const stage = resolve('docs', '.upload-' + token)
  await mkdir(dirname(stage), { recursive: true })
  await mkdir(stage, { mode: 0o770 })
  try {
    const old = statementFiles(id, previous?.statementGeneration)
    const names = [`${id}.th.pdf`, `${id}.en.pdf`, `${id}.pdf`]
    for (let i = 0; i < names.length; i++) {
      const dest = join(stage, names[i]!)
      const upload = uploads[i]
      if (upload) {
        const content = await setProblemPdfTitle(await readFile(upload.path), String(id))
        await writeFile(dest, content, { flag: 'wx', mode: 0o660 })
      } else {
        await copyFile(resolve(old[i]!), dest, constants.COPYFILE_EXCL).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        })
      }
    }
    await syncTree(stage)
    return stage
  } catch (error) {
    await rm(stage, { recursive: true, force: true })
    throw error
  }
}

// Stage first, then commit metadata, keyword rules and generation pointers
// together. Published paths are immutable; a rejected/uncertain COMMIT never
// causes us to remove a directory that may already have been activated.
export async function withClassicRevision<T>(
  db: PrismaService, id: number, previous: Revision | null, files: UploadedFilesObject,
  testcaseCount: string,
  save: (tx: Prisma.TransactionClient, revision: Revision) => Promise<T>
): Promise<T> {
  const token = idToken()
  const pdfStage = await stageStatements(id, previous, files, token)
  const activate = async (testStage?: string) => {
    if (testStage) {
      await validateClassicContents(testStage, testcaseCount)
      await syncTree(testStage)
    }
    let callbackCompleted = false
    const installed: string[] = []
    try {
      return await db.$transaction(async tx => {
        // Serialize activation with retirement even if the separate storage
        // session lock was lost. The row lock synchronizes with queue claims.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(140133,${id}::int)`
        const rows = await tx.$queryRaw<Array<{classicRevision: string | null; show: boolean}>>`
          SELECT "classicRevision",show FROM problem WHERE id=${id} AND area='otog' FOR UPDATE`
        if (previous ? !rows.length || rows[0]!.classicRevision !== previous.classicRevision : rows.length)
          throw new ConflictException('Problem changed; retry the upload.')
        if (!testStage) {
          // Missing files are allowed only for unpublished drafts without a
          // committed testcase pointer. Existing content must remain usable.
          await validateClassicContents(resolve(classicSourcePath(id, previous?.testcaseGeneration)), testcaseCount,
            !previous?.testcaseGeneration && !rows[0]?.show)
        }
        const revision: Revision = {
          classicRevision: token,
          testcaseGeneration: testStage ? token : previous?.testcaseGeneration ?? null,
          statementGeneration: pdfStage ? token : previous?.statementGeneration ?? null,
        }
        if (testStage) {
          const target = resolve(classicSourcePath(id, token))
          installed.push(target)
          await install(testStage, target)
        }
        if (pdfStage) {
          const target = resolve('docs', '.classic', String(id), token)
          installed.push(target)
          await install(pdfStage, target)
        }
        const result = await save(tx, revision)
        callbackCompleted = true
        return result
      }, { timeout: 60000 })
    } catch (error) {
      // Once activation has begun, do not guess the commit outcome. The
      // collector takes the same activation lock and checks current pointers.
      // PDFs are kept for offline reconciliation (including in-flight readers).
      if (installed.length) console.error('Classic activation retained for reconciliation', id, token, callbackCompleted)
      throw error
    }
  }
  try {
    const zip = files?.zip?.[0]
    return zip ? await withStagedTestcases(String(id), zip.path, activate) : await activate()
  } finally {
    if (pdfStage) await rm(pdfStage, { recursive: true, force: true }).catch(error => console.error('Statement staging cleanup failed', error))
  }
}

// No generation may be reactivated. A claim holds a problem-row share lock
// until its durable lease is created. Recovery removes a lease only after
// the previous owner is gone; a retired generation can then be reclaimed.
export async function collectClassicTestcases(db: PrismaService, id: number) {
  const root = resolve('source', '.classic', String(id))
  await db.$transaction(async tx => {
    const [lock] = await tx.$queryRaw<Array<{locked: boolean}>>`
      SELECT pg_try_advisory_xact_lock(140133,${id}::int) AS locked`
    if (!lock?.locked) return
    const active = await tx.$queryRaw<Array<{testcaseGeneration: string | null}>>`
      SELECT "testcaseGeneration" FROM problem WHERE id=${id} FOR UPDATE`
    // Reservations survive result persistence and even submission deletion;
    // only sandbox cleanup or exclusive crash recovery may release them.
    const leases = await tx.$queryRaw<Array<{testcaseGeneration: string | null}>>`
      SELECT "testcaseGeneration" FROM "otogWorkerMemoryReservation" WHERE "problemId"=${id}`
    const retained = new Set([...active, ...leases].map(row => row.testcaseGeneration))
    const entries = await readdir(root, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries) {
      if (entry.isDirectory() && TOKEN.test(entry.name) && !retained.has(entry.name))
        await rm(join(root, entry.name), { recursive: true, force: true })
    }
    // Once a versioned problem is active, no new attempt uses the legacy
    // path. Keep it until every pre-replacement reservation has cleared.
    if ((!active.length || active[0]!.testcaseGeneration) && !retained.has(null))
      await rm(resolve('source', String(id)), { recursive: true, force: true })
    await rmdir(root).catch(error => {
      if (!['ENOENT','ENOTEMPTY','EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
    })
  }, { timeout: 60000 })
}

export async function collectClassicBatch(db: PrismaService, cursor: number) {
  const entries = await readdir(resolve('source', '.classic'), { withFileTypes: true }).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  })
  const ids = entries.filter(entry => entry.isDirectory() && /^[1-9][0-9]*$/.test(entry.name))
    .map(entry => Number(entry.name)).filter(id => id <= 2147483647).sort((a,b) => a-b)
  const next = ids.filter(id => id > cursor).slice(0, 16)
  for (const id of next) await collectClassicTestcases(db, id)
  return next[next.length - 1] ?? 0
}
