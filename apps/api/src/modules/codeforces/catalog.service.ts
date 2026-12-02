import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  rm,
  statfs,
  writeFile,
} from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { z } from 'zod'

import { Prisma } from '@otog/database'
import { ProblemTimeLimitSchema, ProblemMemoryLimitSchema } from '@otog/contract'

import { PrismaService } from '../../core/database/prisma.service'
import { LocalFileManager, S3FileManager } from '../../core/fileManager'
import { environment } from '../../env'
import { classicSourcePath, statementFiles } from '../../utils/problem-statement'
import { updateProblemDoc, updateProblemTestCase } from '../../utils/file.util'
import { withProblemFilesLocks } from '../../utils/problem-files-lock'
import { validateClassicContents } from '../../utils/classic-validation'
import type { UploadedFilesObject } from '../problem/dto/problem.dto'

export type CfUploadedFiles = UploadedFilesObject & {
  attachment?: Express.Multer.File[]
}

export const CatalogForm = z
  .object({
    name: z.string().trim().min(1).max(255),
    sname: z.string().trim().max(255).default(''),
    score: z.coerce.number().int().min(1).max(100000).default(100),
    timeLimit: z.coerce.number().pipe(ProblemTimeLimitSchema),
    memoryLimit: z.coerce.number().pipe(ProblemMemoryLimitSchema),
    case: z
      .string()
      .regex(/^[0-9,\s-]*$/)
      .max(255)
      .default(''),
  })
  .strict()
type Viewer = { id: number; role: string } | undefined

// Files remain in the judge's existing numeric-ID storage. The area is an
// authorization boundary, not a second pointer to an OTOG problem.
@Injectable()
export class CfCatalogService {
  private copying = false
  constructor(private readonly db: PrismaService) {}

  async list(admin = false, search = '', skip = 0) {
    const where = {
      area: 'codeforces',
      ...(!admin ? { show: true } : {}),
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' as const } },
              ...(/^[1-9][0-9]*$/.test(search) && Number(search) <= 2147483647
                ? [{ id: Number(search) }]
                : []),
            ],
          }
        : {}),
    }
    const [data, total] = await Promise.all([
      this.db.problem.findMany({
        where,
        skip,
        take: 50,
        orderBy: { id: 'desc' },
        select: {
          id: true,
          name: true,
          sname: true,
          show: true,
          timeLimit: true,
          memoryLimit: true,
          score: true,
          case: true,
        },
      }),
      this.db.problem.count({ where }),
    ])
    return { data, total }
  }

  async get(id: number, user?: Viewer) {
    const p = await this.db.problem.findFirst({
      where: {
        id,
        area: 'codeforces',
        ...(user?.role === 'admin' ? {} : { show: true }),
      },
      select: {
        id: true,
        name: true,
        sname: true,
        score: true,
        show: true,
        timeLimit: true,
        memoryLimit: true,
        case: true,
        examples: true,
        attachmentMetadata: true,
      },
    })
    if (!p) throw new NotFoundException()
    const [bundle] = await this.db.$queryRaw<
      any[]
    >`SELECT F.config->>'taskType' AS "taskType" FROM "cfProblem" F JOIN "cfContest" C ON C."contestId"=F."contestId" WHERE F."problemId"=${id} AND F.validation='valid' AND C.phase='final' ORDER BY F.id DESC LIMIT 1`
    return {
      ...p,
      canPractice: p.show && !!bundle,
      taskType: bundle?.taskType ?? 'batch',
    }
  }

  async assertStatement(id: number, user?: Viewer, contestId?: number) {
    const p = await this.db.problem.findFirst({
      where: { id, area: 'codeforces' },
      select: { show: true },
    })
    if (!p) throw new NotFoundException()
    if (user?.role === 'admin' || p.show) return
    if (contestId) {
      const [c] = await this.db.$queryRaw<
        any[]
      >`SELECT 1 FROM "cfProblem" P JOIN "cfContest" F ON F."contestId"=P."contestId" JOIN contest C ON C.id=F."contestId" WHERE P."problemId"=${id} AND P."contestId"=${contestId} AND F.phase NOT IN ('draft','cancelled') AND C."timeStart"<=now()`
      if (c) return
    }
    throw new NotFoundException()
  }

  async create(data: z.infer<typeof CatalogForm>) {
    return this.db.problem.create({
      data: { ...data, area: 'codeforces', show: false },
    })
  }

  async update(id: number, data: z.infer<typeof CatalogForm>) {
    return this.db.problem.update({ where: { id, area: 'codeforces' }, data })
  }

  async visibility(id: number, show: boolean) {
    return this.db.$transaction(async tx => {
      // The association path takes the same problem row lock. Never
      // inspect unfinished associations before obtaining this boundary.
      const [problem] = await tx.$queryRaw<Array<{show:boolean}>>`
        SELECT show FROM problem WHERE id=${id} AND area='codeforces' FOR NO KEY UPDATE`
      if (!problem) throw new NotFoundException()
      if (show && !problem.show) {
        const [blocked] = await tx.$queryRaw<any[]>`
          SELECT 1 FROM "cfProblem" P JOIN "cfContest" F ON F."contestId"=P."contestId"
          WHERE P."problemId"=${id} AND F.phase NOT IN ('final','cancelled') LIMIT 1`
        if (blocked)
          throw new ConflictException('Finish or cancel contests using this problem before releasing it to the public problem set.')
      }
      return tx.problem.update({
        where: { id, area: 'codeforces' },
        data: { show, recentShowTime: new Date() },
      })
    })
  }

  async files(id: number, files: CfUploadedFiles) {
    const local = new LocalFileManager()
    try {
      await this.get(id, { id: 0, role: 'admin' })
      if (files?.pdf?.[0])
        await updateProblemDoc(String(id), files.pdf[0].path, local)
      for (const [field, language] of [['pdfTh', 'th'], ['pdfEn', 'en']] as const) {
        if (files?.[field]?.[0]) await updateProblemDoc(String(id), files[field]![0].path, local, language)
      }
      if (files?.zip?.[0])
        await updateProblemTestCase(String(id), files.zip[0].path, local)
      const attachment = files?.attachment?.[0]
      if (attachment) {
        if (
          attachment.size > 16 * 1024 ** 2 ||
          !attachment.originalname.toLowerCase().endsWith('.zip')
        )
          throw new BadRequestException(
            'Starter files must be a ZIP no larger than 16 MiB.'
          )
        await new S3FileManager(environment.S3_BUCKET).putFile(
          `attachment/${id}.zip`,
          await readFile(attachment.path),
          { ContentType: 'application/zip' }
        )
        await this.db.problem.update({
          where: { id, area: 'codeforces' },
          data: {
            attachmentMetadata: {
              name: attachment.originalname,
              size: attachment.size,
              type: 'application/zip',
              lastModified: Date.now(),
            },
          },
        })
      }
      return { saved: true }
    } catch (e) {
      if (e instanceof HttpException) throw e
      throw new BadRequestException(
        'Upload a valid PDF statement and testcase ZIP.'
      )
    } finally {
      for (const f of [
        ...(files?.pdf ?? []),
        ...(files?.pdfTh ?? []),
        ...(files?.pdfEn ?? []),
        ...(files?.zip ?? []),
        ...(files?.attachment ?? []),
      ])
        await rm(f.path, { force: true })
    }
  }

  async copy(id: number, destination: 'otog' | 'codeforces') {
    if (this.copying) throw new ConflictException('กรุณารอสักครู่แล้วลองใหม่')
    this.copying = true
    let created: number | undefined
    let copyCompleted = false
    try {
      const original = await this.db.problem.findFirst({
        where: { id, area: destination === 'otog' ? 'codeforces' : 'otog' },
      })
      if (!original) throw new NotFoundException()
      // Do not publish the new row until every destination file and metadata
      // update is complete. Both problem locks cover the entire copy/export.
      return await this.db.$transaction(async (tx) => {
        const p = await tx.problem.create({
          data: {
            area: destination,
            name: original.name,
            sname: original.sname,
            score: original.score,
            timeLimit: original.timeLimit,
            memoryLimit: original.memoryLimit,
            case: original.case,
            rating: original.rating,
            examples: original.examples ?? Prisma.DbNull,
            show: false,
          },
        })
        created = p.id
        try {
          const result = await withProblemFilesLocks([id, p.id], async () => {
            // Pin the same metadata revision that was used for the destination
            // row. The row share lock also prevents retirement during copying.
            await tx.$queryRaw`SELECT id FROM problem WHERE id=${id} FOR SHARE`
            const current = await tx.problem.findUnique({ where: { id } })
            if (!current || current.classicRevision !== original.classicRevision)
              throw new ConflictException('Source problem changed; retry the import.')
            if (destination === 'codeforces') {
              try {
                await lstat(resolve(classicSourcePath(id, current.testcaseGeneration), 'interactive_script.py'))
                throw new BadRequestException('CF import supports batch and library tasks; interactive tasks need a separate protocol.')
              } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
              }
            }
            await copyLockedProblemFiles(id, p.id, current.testcaseGeneration, current.statementGeneration)
            if (destination === 'otog') {
              const [cf] = await tx.$queryRaw<any[]>`SELECT P.id,P.bundle,P.config,C.phase
                FROM "cfProblem" P JOIN "cfContest" C ON C."contestId"=P."contestId"
                WHERE P."problemId"=${id} AND P.validation='valid' AND C.phase='final' ORDER BY P.id DESC LIMIT 1`
              if (!cf) throw new BadRequestException('Import requires a finalized validated CF bundle.')
              await this.exportTests(p.id, cf, tx)
            }
            // Attachments are copied as objects too, not aliased by presigned URL.
            if (original.attachmentMetadata) {
              await new S3FileManager(environment.S3_BUCKET).copyObject(
                `attachment/${id}.zip`,
                `attachment/${p.id}.zip`
              )
              await tx.problem.update({
                where: { id: p.id },
                data: { attachmentMetadata: original.attachmentMetadata },
              })
            }
            const rules = await tx.problemKeywordRules.findUnique({
              where: { problemId: id },
            })
            if (rules && destination === 'codeforces')
              await tx.problemKeywordRules.create({
                data: {
                  problemId: p.id,
                  requiredKeywords: rules.requiredKeywords,
                  bannedKeywords: rules.bannedKeywords,
                },
              })
            return { id: p.id, importedFrom: id, area: destination, show: false }
          })
          copyCompleted = true
          return result
        } catch (error) {
          // This callback will reject, so Prisma cannot commit its insert.
          // Cleanup only here, after the file operation has stopped.
          await rm(resolve('source', String(p.id)), { recursive: true, force: true })
          for (const file of statementFiles(p.id)) await rm(resolve(file), { force: true })
          throw error
        }
      }, { timeout: 600000 })
    } catch (e) {
      // Once the callback succeeds, a rejected COMMIT has an unknown outcome.
      // Retain files for reconciliation; a momentary absent row proves nothing.
      if (copyCompleted) console.error('CF catalog copy commit outcome uncertain; retained files for problem', created)
      throw e
    } finally {
      this.copying = false
    }
  }

  // Existing historical multi-contest links may be preserved, but a draft
  // sharing a problem would become unpublishable under the exclusive policy.
  // Reject before allocating a copy; repeat under the contest locks because
  // the preflight alone is not an authoritative migration snapshot.
  private async assertLegacyDraftCompatible(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, problemId: number) {
    const [blocked] = await tx.$queryRaw<Array<{contestId:number}>>`
      SELECT P."contestId" FROM "cfProblem" P JOIN "cfContest" F ON F."contestId"=P."contestId"
      WHERE P."problemId"=${problemId} AND F.phase='draft'
        AND EXISTS (SELECT 1 FROM "cfProblem" O WHERE O."problemId"=P."problemId" AND O."contestId"<>P."contestId")
      ORDER BY P."contestId" LIMIT 1`
    if (blocked)
      throw new ConflictException('Legacy problem '+problemId+' is shared by draft contest '+blocked.contestId+'. Reconcile that draft with an independent private problem copy before migrating; preserve historical contest links and submissions.')
  }

  async migrateLegacy() {
    const originals = await this.db.problem.findMany({
      where: { area: 'otog', cfProblems: { some: {} } },
      select: { id: true },
    })
    // Fail before making any copies when the current legacy inventory is
    // incompatible. The locked check below covers changes after preflight.
    for (const old of originals)
      await this.assertLegacyDraftCompatible(this.db, old.id)
    const migrated: Array<{ from: number; to: number }> = []
    for (const old of originals) {
      const copy = await this.copy(old.id, 'codeforces')
      try {
        await this.db.$transaction(
          async (tx) => {
            const problems = await tx.cfProblem.findMany({
              where: { problemId: old.id },
              orderBy: { contestId: 'asc' },
            })
            for (const contestId of [
              ...new Set(problems.map((p) => p.contestId)),
            ])
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(140131,${contestId}::int)`
            // Migration is a legacy association writer too. Do not move
            // links onto a copy that has been released or reused since its
            // creation. Keep existing historical releases; never retract them.
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(140014,1)`
            const [destination] = await tx.$queryRaw<Array<{show:boolean}>>`
              SELECT show FROM problem WHERE id=${copy.id} AND area='codeforces' FOR NO KEY UPDATE`
            const [associated] = await tx.$queryRaw<Array<{found:number}>>`
              SELECT 1 AS found FROM "cfProblem" WHERE "problemId"=${copy.id} LIMIT 1`
            if (!destination || destination.show || associated)
              throw new ConflictException('Migration destination was released or reused; reconcile the copy before retrying.')
            const ids = problems.map((p) => p.id)
            const current = await tx.cfProblem.count({
              where: { id: { in: ids }, problemId: old.id },
            })
            const total = await tx.cfProblem.count({ where: { problemId: old.id } })
            if (!ids.length || current !== ids.length || total !== ids.length)
              throw new ConflictException(
                'Another catalog migration changed these links; retry.'
              )
            await this.assertLegacyDraftCompatible(tx, old.id)
            const [busy] = await tx.$queryRaw<
              any[]
            >`SELECT 1 FROM "cfRun" R JOIN submission S ON S.id=R."submissionId" WHERE R."cfProblemId"=ANY(${ids}::int[]) AND S.status IN ('waiting','grading') LIMIT 1`
            if (busy)
              throw new ConflictException(
                'Wait for CF jobs to finish before migrating existing links.'
              )
            await tx.$executeRaw`UPDATE submission S SET "problemId"=${copy.id} FROM "cfRun" R WHERE R."submissionId"=S.id AND R."cfProblemId"=ANY(${ids}::int[])`
            await tx.$executeRaw`UPDATE "cfRun" SET plan=jsonb_set(plan,'{config,problemId}',to_jsonb(${copy.id}::int)) WHERE "cfProblemId"=ANY(${ids}::int[])`
            await tx.$executeRaw`UPDATE "cfProblem" SET "problemId"=${copy.id},config=jsonb_set(config,'{problemId}',to_jsonb(${copy.id}::int)) WHERE id=ANY(${ids}::int[])`
            for (const contestId of [
              ...new Set(problems.map((p) => p.contestId)),
            ]) {
              await tx.contestProblem.deleteMany({
                where: { contestId, problemId: old.id },
              })
              await tx.contestProblem.create({
                data: { contestId, problemId: copy.id },
              })
            }
          },
          { timeout: 15000 }
        )
      } catch (e) {
        // The copy is already committed, may have been edited/released by
        // another administrator, and migration COMMIT may be uncertain.
        // Never delete the destination or its files on this path.
        console.error('Legacy CF migration failed; retained destination for reconciliation', copy.id)
        throw e
      }
      migrated.push({ from: old.id, to: copy.id })
    }
    return { migrated }
  }

  private async exportTests(id: number, cf: any, tx: Prisma.TransactionClient) {
    // CF custom checkers use input/output/answer and an exit-status protocol.
    // Classic checkers use different arguments and output files. Never
    // silently reinterpret one as the other. Library tasks also require a
    // distinct validated compile protocol. Only standard batch is supported.
    if (cf.phase !== 'final')
      throw new BadRequestException('Import requires a finalized CF contest bundle.')
    if (cf.config?.checkerSource || cf.config?.taskType !== 'batch')
      throw new BadRequestException('CF custom-checker and library imports are not supported. Re-author the problem using the classic grading protocol.')
    if (!/^[a-f0-9]{32}$/.test(cf.bundle))
      throw new BadRequestException('Invalid CF bundle.')
    const source = resolve('source/.codeforces', cf.bundle),
      target = resolve('source', String(id))
    const info = await lstat(source)
    if (!info.isDirectory() || info.isSymbolicLink())
      throw new BadRequestException('CF bundle is unavailable.')
    const manifestPath = join(source, 'manifest.json')
    const manifestInfo = await lstat(manifestPath).catch(() => null)
    if (!manifestInfo?.isFile() || manifestInfo.isSymbolicLink())
      throw new BadRequestException('CF bundle manifest is unavailable.')
    let manifest: unknown
    try { manifest = JSON.parse(await readFile(manifestPath, 'utf8')) }
    catch { throw new BadRequestException('Invalid CF bundle manifest.') }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
      throw new BadRequestException('Invalid CF bundle manifest.')
    const inventory = new Map<string, string>()
    for (const [name, digest] of Object.entries(manifest)) {
      if (!/^[A-Za-z0-9_-]+\.(?:in|sol|h|hpp|c|cpp|py)$/.test(name))
        throw new BadRequestException('Invalid CF bundle file.')
      if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
        throw new BadRequestException('Invalid CF bundle manifest digest.')
      const entry = await lstat(join(source, name)).catch(() => null)
      if (!entry?.isFile() || entry.isSymbolicLink())
        throw new BadRequestException('CF bundle file is unavailable.')
      inventory.set(name, digest)
    }
    const helpers = [...inventory.keys()].filter(name => /\.(?:h|hpp|c|cpp|py)$/.test(name))
    // CF exposes .hpp in addition to the classic helper set; reject instead
    // of dropping those dependencies. Reserved checker/solution names can
    // change the classic protocol or collide with the submitted program.
    if (helpers.some(name=>name.endsWith('.hpp') || /^(?:solution\.|check\.cpp$|thaco\.cpp$|partial\.cpp$|interactive_script\.py$)/.test(name)))
      throw new BadRequestException('CF bundle contains helpers unsupported by the classic grading protocol.')
    // The destination is newly allocated and private. Do not retain any
    // mutable catalog grading files (including subtask.json/command.yaml).
    // The finalized bundle is the sole source of exported grading inputs.
    for (const name of await readdir(target))
      await rm(join(target, name), { recursive: true, force: true })
    let total = 0,
      number = 0
    const disk = await statfs(target),
      budget = Math.min(
        2 * 1024 ** 3,
        Number(disk.bavail) * Number(disk.bsize) - 3 * 1024 ** 3
      )
    async function copy(name: string, destination: string) {
        const expectedDigest = inventory.get(name)
        if (!expectedDigest)
          throw new BadRequestException('Required CF bundle file is missing from manifest.')
      const s = await lstat(join(source, name))
      total += s.size
      if (!s.isFile() || s.isSymbolicLink() || total > budget)
        throw new BadRequestException(
          'CF export exceeds its allowance or contains an invalid file.'
        )
      await copyFile(join(source, name), join(target, destination))
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(join(target, destination)))
        hash.update(chunk)
      if (hash.digest('hex') !== expectedDigest)
        throw new BadRequestException('CF bundle file does not match its finalized manifest.')
    }
    for (const name of helpers) await copy(name,name)
    const tests = cf.config.fullTests as number[]
    if (
      !Array.isArray(tests) ||
      !tests.length ||
      tests.length > 1000 ||
      tests.some((n) => !Number.isSafeInteger(n) || n < 1 || n > 2147483647)
    )
      throw new BadRequestException('Invalid full test list.')
    for (const test of tests) {
      number++
      await copy(`${test}.in`, `${number}.in`)
      await copy(`${test}.sol`, `${number}.sol`)
    }
    const hacks = await tx.$queryRaw<
      Array<{ input: string; answer: string }>
    >`SELECT H.input,H.answer FROM "cfHack" H JOIN "cfRun" R ON R."submissionId"=H."submissionId" WHERE R."cfProblemId"=${cf.id} AND H.state='successful' AND H.answer IS NOT NULL ORDER BY H."submissionId" LIMIT 10001`
    for (const h of hacks) {
      total += Buffer.byteLength(h.input) + Buffer.byteLength(h.answer)
      if (++number > 10000 || total > budget)
        throw new BadRequestException(
          'CF system tests exceed the export allowance.'
        )
      await writeFile(join(target, number + '.in'), h.input)
      await writeFile(join(target, number + '.sol'), h.answer)
    }
    // CF system judging is binary, not proportional per-test scoring.
    // An explicit grouped layout preserves all-or-nothing acceptance.
    await writeFile(join(target,'subtask.json'), JSON.stringify({
      version:1, data:{'subtask 1':{case:'1-'+number,group:true,score:100}}
    }))
    await validateClassicContents(target,String(number))
    await tx.problem.update({
      where: { id },
      data: {
        case: String(number),
        timeLimit: cf.config.timeLimit,
        memoryLimit: cf.config.memoryLimit,
      },
    })
  }
}

export async function copyProblemFiles(from: number, to: number) {
  return withProblemFilesLocks([from, to], () => copyLockedProblemFiles(from, to))
}

async function copyLockedProblemFiles(from: number, to: number, testcaseGeneration?: string | null, statementGeneration?: string | null) {
  if (
    !Number.isSafeInteger(from) ||
    from < 1 ||
    !Number.isSafeInteger(to) ||
    to < 1 ||
    from === to
  )
    throw new Error('Invalid copy IDs')
  const base = resolve('source'),
    target = join(base, String(to))
  await mkdir(base, { recursive: true })
  const disk = await statfs(base)
  const budget = Math.min(
    2 * 1024 ** 3,
    Number(disk.bavail) * Number(disk.bsize) - 3 * 1024 ** 3
  )
  if (budget <= 0)
    throw new ConflictException(
      'Insufficient disk space to import this problem.'
    )
  let count = 0,
    bytes = 0
  async function copy(source: string, dest: string) {
    const info = await lstat(source)
    if (++count > 10000 || info.isSymbolicLink())
      throw new BadRequestException(
        'Problem import contains links or too many files.'
      )
    if (info.isDirectory()) {
      await mkdir(dest)
      for (const name of await readdir(source))
        await copy(join(source, name), join(dest, name))
    } else if (info.isFile()) {
      bytes += info.size
      if (bytes > budget)
        throw new BadRequestException(
          'Problem import exceeds its disk allowance.'
        )
      await copyFile(source, dest, constants.COPYFILE_EXCL)
    } else
      throw new BadRequestException('Problem imports require regular files.')
  }
  const original = resolve(classicSourcePath(from, testcaseGeneration))
  const exists = await lstat(original).then(
    () => true,
    (e) => {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw e
    }
  )
  if (exists) await copy(original, target)
  else await mkdir(target)
  await mkdir(resolve('docs'), { recursive: true })
  const originals = statementFiles(from, statementGeneration), targets = statementFiles(to)
  for (let i = 0; i < originals.length; i++) {
    try { await copy(resolve(originals[i]!), resolve(targets[i]!)) } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
    }
  }
}
