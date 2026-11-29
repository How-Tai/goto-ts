import { activityOwnerFilter, assertActivityReadable, ActivityViewer } from '../../utils/activity-visibility'
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common'
import { hashPassword } from '../../utils/password'
import { Role } from 'src/core/constants'
import { PrismaService } from 'src/core/database/prisma.service'
import { userList } from 'src/utils'
import { searchId } from 'src/utils/search'
import { contestResultsFilter } from 'src/utils/contest-visibility'
import { ShortLivedCache } from '../../utils/short-lived-cache'
import { leaderboardPage, LeaderboardRow } from '../../utils/leaderboard'

import { ListPaginationQuerySchema, LeaderboardQuerySchema } from '@otog/contract'
import { ContestMode, Prisma, User } from '@otog/database'

export const WITHOUT_PASSWORD = {
  id: true,
  username: true,
  showName: true,
  role: true,
  rating: true,
  showInLeaderboard: true,
} as const

@Injectable()
export class UserService {
  private readonly leaderboardStats = new ShortLivedCache<LeaderboardRow[]>(1000)
  constructor(private readonly prisma: PrismaService) {}

  async create(data: Pick<User, 'username' | 'password' | 'showName'>) {
    this.validateName(data.username)
    this.validateName(data.showName)
    if (typeof data.password !== 'string' || !data.password.length || data.password.includes('\0')) {
      throw new BadRequestException('Password must contain at least one character and no NUL bytes.')
    }
    const userNameExists = await this.findOneByUsername(data.username)
    if (userNameExists) {
      throw new ConflictException('username was taken.')
    }
    const showNameExists = await this.findOneByShowName(data.showName)
    if (showNameExists) {
      throw new ConflictException('showName was taken.')
    }
    const passwordHash = await hashPassword(data.password)
    try {
      await this.prisma.user.create({
        data: {
          username: data.username,
          password: passwordHash,
          showName: data.showName,
          role: Role.User,
        },
      })
    } catch (error) {
      this.rethrowUserWrite(error)
    }
    this.leaderboardStats.clear()
    return { message: 'Create user complete.', status: true }
  }

  async getUsersForAdmin(args: ListPaginationQuerySchema) {
    return this.prisma.user.findMany({
      take: args.limit,
      skip: args.skip,
      where: args.search
        ? {
            OR: [
              searchId(args.search),
              { showName: { contains: args.search, mode: 'insensitive' } },
              { username: { contains: args.search, mode: 'insensitive' } },
            ],
          }
        : undefined,
      select: {
        id: true,
        username: true,
        showName: true,
        role: true,
        rating: true,
        showInLeaderboard: true,
      },
      orderBy: { id: 'desc' },
    })
  }
  async getLeaderboard(
    args: LeaderboardQuerySchema,
    requestingUserId: number | undefined,
    isAdminUser: boolean,
  ) {
    // Share expensive solve aggregation across pages, searches and viewers.
    // Keep the private rows internal; every response applies its own visibility.
    const rows = await this.leaderboardStats.get(() => this.prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL statement_timeout = '3s'`
      const now = new Date()
      return tx.$queryRaw<LeaderboardRow[]>`
      WITH stats AS (
        SELECT u.id, u.username, u."showName", u.role, u.rating, u."showInLeaderboard",
          COUNT(DISTINCT CASE WHEN p.area='otog' AND p.show AND (
            s."contestId" IS NULL OR
            c."scoreboardPolicy" = 'DURING_CONTEST' AND c."timeStart" < ${now} OR
            c."scoreboardPolicy" = 'AFTER_CONTEST' AND c."timeEnd" < ${now}
          ) THEN s."problemId" END)::int AS "passedCount",
          COUNT(DISTINCT CASE WHEN p.area='otog' THEN s."problemId" END)::int AS "passedCountAll"
        FROM "user" u
        LEFT JOIN "submission" s ON s."userId" = u.id AND s.status = 'accept'
        LEFT JOIN "problem" p ON p.id = s."problemId"
        LEFT JOIN "contest" c ON c.id = s."contestId"
        GROUP BY u.id
      )
      SELECT * FROM stats ORDER BY "passedCount" DESC, COALESCE(rating, 0) DESC, "showName", id
    `
    }, { timeout: 5000, maxWait: 3000 }))
    return leaderboardPage(rows, args, requestingUserId, isAdminUser)
  }

  async getUsersCountForAdmin(args: ListPaginationQuerySchema) {
    return this.prisma.user.count({
      where: args.search
        ? {
            OR: [
              searchId(args.search),
              { showName: { contains: args.search, mode: 'insensitive' } },
              { username: { contains: args.search, mode: 'insensitive' } },
            ],
          }
        : undefined,
    })
  }

  async findOneByUsername(username: string) {
    return this.prisma.user.findUnique({
      where: { username },
      select: WITHOUT_PASSWORD,
    })
  }

  async findOneById(id: number) {
    return this.prisma.user.findUnique({
      where: { id },
      select: WITHOUT_PASSWORD,
    })
  }

  async findOneByShowName(showName: string) {
    return this.prisma.user.findUnique({
      where: { showName },
      select: WITHOUT_PASSWORD,
    })
  }

  async updateShowNameById(showName: string, id: number) {
    this.validateName(showName)
    const showNameExists = await this.findOneByShowName(showName)
    if (showNameExists && showNameExists.id !== id) {
      throw new ConflictException('showName was taken.')
    }
    const updated = await this.prisma.user.update({
      where: { id },
      data: { showName },
      select: { showName: true },
    })
    this.leaderboardStats.clear()
    return updated
  }

  async updateLeaderboardVisibilityById(showInLeaderboard: boolean, id: number) {
    const updated = await this.prisma.user.update({
      where: { id },
      data: { showInLeaderboard },
      select: { showInLeaderboard: true },
    })
    this.leaderboardStats.clear()
    return updated
  }


  async getUserProfileById(id: number, viewer?: ActivityViewer) {
    return this.prisma.user.findUnique({
      where: { id },
      select: {
        ...WITHOUT_PASSWORD,
        userContest: {
          select: {
            contest: {
              select: {
                id: true,
                name: true,
                timeStart: true,
              },
            },
            rank: true,
            ratingAfterUpdate: true,
          },
          where: { rank: { not: null }, contest: { mode: ContestMode.rated }, user: activityOwnerFilter(viewer) },
        },
      },
    })
  }

  async onlineUser() {
    const checkList = new Map()
    const onlineUser = Array.from(userList.values())
    return onlineUser.filter((user) => {
      if (checkList.get(user.id)) return false
      checkList.set(user.id, true)
      return true
    })
  }

  async updateUser(userId: number, userData: Prisma.UserUpdateInput) {
    const { password, ...data } = userData
    if (data.username !== undefined) this.validateName(data.username)
    if (data.showName !== undefined) this.validateName(data.showName)
    if (data.role === 'admin' && data.showInLeaderboard === undefined) data.showInLeaderboard = false
    if (password !== undefined && typeof password !== 'string') throw new BadRequestException('Invalid password.')
    if (typeof password === 'string' && password.includes('\0')) throw new BadRequestException('Invalid password.')
    // The admin form sends an empty password when keeping the existing one.
    const passwordHash = password ? await hashPassword(password) : undefined
    try {
      const updated = await this.prisma.$transaction(async tx => {
        const updated = await tx.user.update({
          where: { id: userId },
          data: { ...data, ...(passwordHash ? { password: passwordHash } : {}) },
          select: WITHOUT_PASSWORD,
        })
        if (passwordHash || data.role !== undefined) {
          await tx.refreshToken.updateMany({ where: { userId }, data: { used: true } })
        }
        return updated
      })
      this.leaderboardStats.clear()
      return updated
    } catch (error) {
      this.rethrowUserWrite(error)
    }
  }

  private validateName(value: unknown) {
    if (typeof value !== 'string' || [...value].length < 1 || [...value].length > 50 || value.includes('\0')) {
      throw new BadRequestException('Names must contain 1–50 characters and no NUL bytes.')
    }
  }

  private rethrowUserWrite(error: unknown): never {
    const code = (error as { code?: string })?.code
    if (code === 'P2002') throw new ConflictException('Username or display name was taken.')
    if (code === 'P2025') throw new NotFoundException('User not found.')
    throw error
  }

  async getPassedProblems(userId: number, sortBy: 'id' | 'solvedDate', viewer?: { id: number; role: string }) {
    await assertActivityReadable(this.prisma, userId, viewer)
    const isAdminUser = viewer?.role === 'admin'
    const submissions = await this.prisma.submission.findMany({
      where: {
        userId,
        user: activityOwnerFilter(viewer),
        status: 'accept',
        problem: { area: 'otog', ...(!isAdminUser ? { show: true } : {}) },
        ...(!isAdminUser && viewer?.id !== userId ? {
          OR: [{ contestId: null }, { contest: contestResultsFilter() }],
        } : {}),
      },
      select: {
        id: true,
        creationDate: true,
        problem: {
          select: {
            id: true,
            name: true,
            sname: true,
            score: true,
            show: true,
          },
        },
      },
    })

    const problemMap = new Map<number, {
      id: number
      name: string
      sname: string | null
      score: number
      show: boolean
      solvedDate: Date
      submissionId: number
    }>()

    for (const sub of submissions) {
      const p = sub.problem
      const existing = problemMap.get(p.id)
      if (!existing || sub.creationDate > existing.solvedDate) {
        problemMap.set(p.id, {
          id: p.id,
          name: p.name,
          sname: p.sname,
          score: p.score,
          show: p.show,
          solvedDate: sub.creationDate,
          submissionId: sub.id,
        })
      }
    }

    const passedProblems = Array.from(problemMap.values())

    if (sortBy === 'id') {
      passedProblems.sort((a, b) => a.id - b.id)
    } else {
      passedProblems.sort((a, b) => b.solvedDate.getTime() - a.solvedDate.getTime())
    }

    return passedProblems
  }
}
