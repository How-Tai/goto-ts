import { NotFound } from '@aws-sdk/client-s3'
import { rm } from 'node:fs/promises'
import { readableProblemFilter } from '../../utils/problem-visibility'
import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
  ConflictException,
  OnModuleInit,
  OnModuleDestroy,
} from '@nestjs/common'
import { PrismaService } from 'src/core/database/prisma.service'
import {
  FileManager,
  LocalFileManager,
  S3FileManager,
} from 'src/core/fileManager'
import { environment } from 'src/env'
import { withClassicRevision, collectClassicTestcases, collectClassicBatch } from '../../utils/classic-revisions'
import { withProblemFilesLock } from '../../utils/problem-files-lock'
import { searchId } from 'src/utils/search'

import {
  PassedUserSchema,
  ProblemFormSchema,
  ProblemTableRowSchema,
  splitKeywords,
  KeywordRules,
} from '@otog/contract'
import { Prisma, SubmissionStatus, UserRole } from '@otog/database'

import { UploadedFilesObject } from './dto/problem.dto'
import { classicSourcePath, resolveProblemStatement, StatementLanguage } from '../../utils/problem-statement'
import { validateClassicContents } from '../../utils/classic-validation'

export const WITHOUT_EXAMPLE = {
  id: true,
  name: true,
  sname: true,
  score: true,
  timeLimit: true,
  memoryLimit: true,
  show: true,
  recentShowTime: true,
  case: true,
  rating: true,
}

@Injectable()
export class ProblemService implements OnModuleInit, OnModuleDestroy {
  private collectionTimer?: ReturnType<typeof setInterval>
  private collecting = false
  private collectionCursor = 0

  onModuleInit() {
    this.collectionTimer = setInterval(() => {
      if (this.collecting) return
      this.collecting = true
      void collectClassicBatch(this.prisma, this.collectionCursor)
        .then(cursor => { this.collectionCursor = cursor })
        .catch(error => console.error('Classic generation cleanup failed', error))
        .finally(() => { this.collecting = false })
    }, 60_000)
    this.collectionTimer.unref()
  }

  onModuleDestroy() {
    if (this.collectionTimer) clearInterval(this.collectionTimer)
  }

  private fileManager: FileManager
  private attachmentManager: S3FileManager
  constructor(private readonly prisma: PrismaService) {
    this.fileManager = new LocalFileManager()
    this.attachmentManager = new S3FileManager(environment.S3_BUCKET)
  }

  async getKeywordRules(problemId: number): Promise<KeywordRules> {
    const rows = await this.prisma.$queryRaw<KeywordRules[]>`SELECT "requiredKeywords", "bannedKeywords" FROM "otogProblemKeywordRules" WHERE "problemId"=${problemId}`
    return rows[0] ?? { requiredKeywords: [], bannedKeywords: [] }
  }

  async canRead(problemId: number, user?: { id: number; role: string }) {
    return !!await this.prisma.problem.findFirst({ where: { id: problemId, ...readableProblemFilter(user) }, select: { id: true } })
  }

  private async saveKeywordRules(tx: Prisma.TransactionClient, problemId: number, input: { requiredKeywords?: string; bannedKeywords?: string }) {
    if (input.requiredKeywords === undefined && input.bannedKeywords === undefined) return
    const rows = await tx.$queryRaw<KeywordRules[]>`SELECT "requiredKeywords", "bannedKeywords" FROM "otogProblemKeywordRules" WHERE "problemId"=${problemId}`
    const required = input.requiredKeywords === undefined ? rows[0]?.requiredKeywords ?? [] : splitKeywords(input.requiredKeywords)
    const banned = input.bannedKeywords === undefined ? rows[0]?.bannedKeywords ?? [] : splitKeywords(input.bannedKeywords)
    if (required.some(word => banned.includes(word))) throw new BadRequestException('A keyword cannot be both required and banned.')
    await tx.$executeRaw`INSERT INTO "otogProblemKeywordRules" ("problemId","requiredKeywords","bannedKeywords") VALUES (${problemId},${required}::text[],${banned}::text[])
      ON CONFLICT ("problemId") DO UPDATE SET "requiredKeywords"=EXCLUDED."requiredKeywords","bannedKeywords"=EXCLUDED."bannedKeywords","updatedAt"=now()`
  }

  private classicMetadata(input: ProblemFormSchema) {
    return {
      name: input.name, sname: input.sname, score: input.score,
      timeLimit: input.timeLimit, memoryLimit: input.memoryLimit, case: input.case,
    }
  }

  private async cleanupUploads(files: UploadedFilesObject) {
    for (const file of [...(files?.pdf ?? []), ...(files?.pdfTh ?? []), ...(files?.pdfEn ?? []), ...(files?.zip ?? [])])
      await rm(file.path, { force: true }).catch(error => console.error('Upload cleanup failed', error))
  }

  async create(problemData: ProblemFormSchema, files: UploadedFilesObject) {
    try {
      // Reserve the ID without exposing a half-created problem. Sequence
      // gaps on failed uploads are expected and never reused.
      const [reserved] = await this.prisma.$queryRaw<Array<{id: number}>>`
        SELECT nextval(pg_get_serial_sequence('problem','id'))::int AS id`
      if (!reserved) throw new Error('Could not allocate problem ID.')
      const id = reserved.id
      return await withProblemFilesLock(id, () => withClassicRevision(
        this.prisma, id, null, files, problemData.case, async (tx, revision) => {
          const created = await tx.problem.create({
            data: { id, ...this.classicMetadata(problemData), ...revision, show: false },
            select: WITHOUT_EXAMPLE,
          })
          await this.saveKeywordRules(tx, id, problemData)
          return created
        }))
    } catch (err) {
      if (err instanceof HttpException) throw err
      console.error(err)
      throw new BadRequestException()
    } finally { await this.cleanupUploads(files) }
  }

  async replaceByProblemId(problemId: number, problemData: ProblemFormSchema, files: UploadedFilesObject) {
    try {
      return await withProblemFilesLock(problemId, async () => {
        const previous = await this.prisma.problem.findFirst({
          where: { id: problemId, area: 'otog' },
          select: { classicRevision: true, testcaseGeneration: true, statementGeneration: true },
        })
        if (!previous) throw new NotFoundException()
        const result = await withClassicRevision(this.prisma, problemId, previous, files, problemData.case, async (tx, revision) => {
          const updated = await tx.problem.update({
            where: { id: problemId, area: 'otog' },
            data: { ...this.classicMetadata(problemData), ...revision },
            select: WITHOUT_EXAMPLE,
          })
          await this.saveKeywordRules(tx, problemId, problemData)
          return updated
        })
        // Cleanup is best effort after activation, never turn a committed edit
        // into an apparent failure just because retirement was delayed.
        await collectClassicTestcases(this.prisma, problemId).catch(error => console.error('Classic retirement delayed', error))
        return result
      })
    } catch (err) {
      if (err instanceof HttpException) throw err
      console.error(err)
      throw new BadRequestException()
    } finally { await this.cleanupUploads(files) }
  }

  async findMany(args: {
    show?: boolean
    userId?: number
    isAdmin?: boolean
  }): Promise<Array<ProblemTableRowSchema>> {
    const where = { area: 'otog', show: args.show }
    const [problems, passedCounts] = await Promise.all([
      this.prisma.problem.findMany({
        where: where,
        select: {
          id: true,
          name: true,
          sname: true,
          score: true,
          timeLimit: true,
          memoryLimit: true,
          show: true,
          recentShowTime: true,
          case: true,
          rating: true,
          submission: args.userId
            ? {
                select: {
                  id: true,
                  status: true,
                  userId: true,
                  public: true,
                },
                orderBy: { creationDate: 'desc' },
                where: { userId: args.userId },
                take: 1,
              }
            : undefined,
        },
        orderBy: { id: 'desc' },
      }),
      // Visibility can be restricted immediately by an admin or deadline edit.
      // Do not cache public counts computed from an older contest policy.
      this.prisma.$queryRaw<Array<{ id: number; passedCount: number }>>(Prisma.sql`
        SELECT S."problemId" AS id, COUNT(DISTINCT S."userId")::int AS "passedCount"
        FROM submission S
        JOIN "user" U ON U.id = S."userId"
        JOIN problem P ON P.id = S."problemId"
        LEFT JOIN contest C ON C.id=S."contestId"
        WHERE P.area='otog' AND S.status = 'accept' AND U.role <> 'admin'
          ${args.show === undefined ? Prisma.empty : Prisma.sql`AND P.show = ${args.show}`}
          ${args.isAdmin ? Prisma.empty : Prisma.sql`AND (S."contestId" IS NULL
            OR (C."scoreboardPolicy"='DURING_CONTEST' AND C."timeStart"<statement_timestamp())
            OR (C."scoreboardPolicy"='AFTER_CONTEST' AND C."timeEnd"<statement_timestamp()))`}
        GROUP BY S."problemId"
      `),
    ])

    const problemIdToPassedCount = new Map<number, number>()
    passedCounts.forEach((problem) => {
      problemIdToPassedCount.set(problem.id, problem.passedCount)
    })

    return problems.map((problem) => ({
      id: problem.id,
      name: problem.name,
      sname: problem.sname,
      score: problem.score,
      timeLimit: problem.timeLimit,
      memoryLimit: problem.memoryLimit,
      show: problem.show,
      recentShowTime: problem.recentShowTime,
      case: problem.case,
      rating: problem.rating,
      latestSubmission: problem.submission?.[0] ?? null,
      passedCount: problemIdToPassedCount.get(problem.id) ?? 0,
    }))
  }

  async findOneById(id: number) {
    return this.prisma.problem.findUnique({
      where: { id, area: 'otog' },
      select: WITHOUT_EXAMPLE,
    })
  }

  async findOneByIdWithExamples(id: number) {
    return this.prisma.problem.findFirst({ where: { id, area: 'otog' } })
  }

  async getProblemDocStream(problemId: number, filePath?: string) {
    const selected = filePath ?? (await this.getProblemDocMetadata(problemId)).filePath
    return this.fileManager.getFileReadStream(selected)
  }

  async getProblemDocMetadata(problemId: number, language: StatementLanguage = 'th') {
    const problem = await this.prisma.problem.findFirst({
      where: { id: problemId, area: 'otog' }, select: { statementGeneration: true },
    })
    if (!problem) throw new NotFoundException()
    return resolveProblemStatement(problemId, this.fileManager, language, problem.statementGeneration)
  }

  async changeProblemShowById(problemId: number, show: boolean) {
    return withProblemFilesLock(problemId, () => this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(140133,${problemId}::int)`
      const [problem] = await tx.$queryRaw<Array<{case: string | null; testcaseGeneration: string | null}>>`
        SELECT "case","testcaseGeneration" FROM problem WHERE id=${problemId} AND area='otog' FOR UPDATE`
      if (!problem) throw new NotFoundException()
      if (show) await validateClassicContents(classicSourcePath(problemId, problem.testcaseGeneration), problem.case ?? '')
      return tx.problem.update({
        where: { id: problemId, area: 'otog' },
        data: { show, recentShowTime: new Date() },
        select: WITHOUT_EXAMPLE,
      })
    }))
  }

  async findPassedUser(args: {
    problemId: number
    isAdmin?: boolean
  }): Promise<Array<PassedUserSchema>> {
    // One SQL statement: selection and returned accepted submission share
    // exactly the same visibility snapshot, including policy edits.
    const rows = await this.prisma.$queryRaw<Array<{
      id:number; role:UserRole; username:string; showName:string; rating:number|null;
      submissionId:number; public:boolean;
    }>>(Prisma.sql`
      SELECT U.id,U.role,U.username,U."showName",U.rating,S.id AS "submissionId",S.public
      FROM "user" U JOIN LATERAL (
        SELECT S.id,S.public FROM submission S
        JOIN problem P ON P.id=S."problemId"
        LEFT JOIN contest C ON C.id=S."contestId"
        WHERE S."userId"=U.id AND S."problemId"=${args.problemId}
          AND S.status='accept' AND P.area='otog'
          ${args.isAdmin ? Prisma.empty : Prisma.sql`AND (S."contestId" IS NULL
            OR (C."scoreboardPolicy"='DURING_CONTEST' AND C."timeStart"<statement_timestamp())
            OR (C."scoreboardPolicy"='AFTER_CONTEST' AND C."timeEnd"<statement_timestamp()))`}
        ORDER BY S."creationDate" DESC,S.id DESC LIMIT 1
      ) S ON true WHERE U.role<>'admin' ORDER BY U.id DESC`)
    return rows.map(({submissionId,public:shared,...user})=>({
      ...user, passedSubmission:{id:submissionId,status:SubmissionStatus.accept,userId:user.id,public:shared},
    }))
  }

  async delete(problemId: number) {
    try {
      return await withProblemFilesLock(problemId, async () => {
        const problem = await this.prisma.$transaction(async tx => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(140133,${problemId}::int)`
          const rows = await tx.$queryRaw<Array<{id: number}>>`SELECT id FROM problem WHERE id=${problemId} AND area='otog' FOR UPDATE`
          if (!rows.length) throw new NotFoundException()
          const active = await tx.$queryRaw<Array<{id: number}>>`SELECT "submissionId" AS id FROM "otogWorkerMemoryReservation"
            WHERE "problemId"=${problemId} LIMIT 1`
          if (active.length) throw new ConflictException('Wait for active grading before deleting a problem.')
          return tx.problem.delete({ where: { id: problemId, area: 'otog' }, select: WITHOUT_EXAMPLE })
        })
        // Legacy paths have no new readers once the row is gone. Statement
        // generations are retained for readers which already selected a PDF.
        await rm(`source/${problemId}`, { recursive: true, force: true }).catch(error => console.error('Legacy cleanup delayed', error))
        await collectClassicTestcases(this.prisma, problemId).catch(error => console.error('Classic retirement delayed', error))
        return problem
      })
    } catch (e) {
      if (e instanceof HttpException) throw e
      console.log(e)
      throw new BadRequestException()
    }
  }

  async updateProblemExamples(problemId: number, examples: object) {
    try {
      return this.prisma.problem.update({
        data: { examples },
        where: { id: problemId, area: 'otog' },
        select: { examples: true },
      })
    } catch (e) {
      console.log(e)
      throw new BadRequestException()
    }
  }

  async getProblemsForAdmin(args: {
    skip: number
    limit: number
    search?: string
  }) {
    const problems = await this.prisma.problem.findMany({
      take: args.limit,
      skip: args.skip,
      where: { area: 'otog', AND: args.search
        ? { OR: [searchId(args.search),
          { name: { contains: args.search, mode: 'insensitive' } },
          { sname: { contains: args.search, mode: 'insensitive' } }] }
        : undefined },
      select: {
        id: true,
        name: true,
        sname: true,
        show: true,
        case: true,
        memoryLimit: true,
        timeLimit: true,
        recentShowTime: true,
        score: true,
        attachmentMetadata: true,
      },
      orderBy: { id: 'desc' },
    })
    const ids = problems.map(problem => problem.id)
    if (!ids.length) return []
    const rules = await this.prisma.$queryRaw<Array<KeywordRules & { problemId: number }>>`SELECT "problemId","requiredKeywords","bannedKeywords" FROM "otogProblemKeywordRules" WHERE "problemId"=ANY(${ids}::integer[])`
    const byId = new Map(rules.map(rule => [rule.problemId, rule]))
    return problems.map(problem => ({ ...problem, requiredKeywords: byId.get(problem.id)?.requiredKeywords ?? [], bannedKeywords: byId.get(problem.id)?.bannedKeywords ?? [] }))
  }
  async getProblemsCountForAdmin(args: { search?: string }) {
    return await this.prisma.problem.count({
      where: { area: 'otog', AND: args.search
        ? { OR: [searchId(args.search),
          { name: { contains: args.search, mode: 'insensitive' } },
          { sname: { contains: args.search, mode: 'insensitive' } }] }
        : undefined },
    })
  }

  async searchProblem(args: { skip: number; limit: number; search?: string }) {
    return await this.prisma.problem.findMany({
      take: args.limit,
      skip: args.skip,
      where: { area: 'otog', AND: args.search
        ? { OR: [searchId(args.search),
          { name: { contains: args.search, mode: 'insensitive' } },
          { sname: { contains: args.search, mode: 'insensitive' } }] }
        : undefined },
      select: {
        id: true,
        name: true,
        sname: true,
      },
      orderBy: { id: 'desc' },
    })
  }

  async uploadAttachment(args: {
    problemId: number
    body: {
      metadata: {
        type: string
        name: string
        size: number
        lastModified: number
      }
    }
  }) {
    const [url] = await Promise.all([
      this.attachmentManager.generatePutPresignedUrl(
        `attachment/${args.problemId}.zip`
      ),
      this.prisma.problem.update({
        where: { id: args.problemId, area: 'otog' },
        data: { attachmentMetadata: args.body.metadata },
      }),
    ])
    return { url }
  }

  async downloadAttachment(problemId: number) {
    const problem = await this.prisma.problem.findUnique({
      where: { id: problemId, area: 'otog' },
      select: { attachmentMetadata: true },
    })
    if (!problem || !problem.attachmentMetadata) {
      throw new NotFoundException('Attachment not found')
    }
    try {
      const url = await this.attachmentManager.generateGetPresignedUrl(
        `attachment/${problemId}.zip`
      )
      return { url, metadata: problem.attachmentMetadata as any }
    } catch (e) {
      if (e instanceof NotFound) {
        throw new NotFoundException('Attachment not found')
      }
      throw e
    }
  }
}
