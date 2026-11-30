import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common'
import { JwtService } from '@nestjs/jwt'
import { hashPassword, verifyPassword } from '../../utils/password'
import { PrismaService } from 'src/core/database/prisma.service'
import { v4 as uuidv4 } from 'uuid'
import { createHash } from 'node:crypto'

import { Prisma, RefreshToken, User } from '@otog/database'

import { UserDTO } from '../user/dto/user.dto'
import { UserService } from '../user/user.service'

// A consumed RID can recover only its immediate live successor, briefly.
// It never authorizes API requests itself and cannot create another successor.
const RECOVERY_MS = 60_000
export const ACCESS_TOKEN_TTL_SECONDS = 12 * 60 * 60

@Injectable()
export class AuthService {
  // Passport passes the verified DTO through the current request. Keep the
  // credential revision and optional upgrade private and single-use.
  private readonly verifiedLogins = new WeakMap<UserDTO, {
    id: number
    revision: number
    upgradedHash?: string
  }>()

  constructor(
    private userService: UserService,
    private jwtService: JwtService,
    private readonly prisma: PrismaService
  ) {}

  async signup(data: Pick<User, 'username' | 'password' | 'showName'>) {
    return await this.userService.create(data)
  }

  async validateUser(username: string, password: string) {
    const user = await this.prisma.user.findUnique({
      where: { username },
      select: { id: true, username: true, showName: true, role: true, rating: true,
        showInLeaderboard: true, password: true, authRevision: true },
    })
    if (!user) throw new UnauthorizedException('Invalid username or password.')
    if (!await verifyPassword(password, user.password)) return null
    // Expensive KDF work stays outside the user-row lock. The upgraded hash
    // is written only after the same verified revision has been locked.
    const upgradedHash = user.password.startsWith('scrypt$') ? undefined : await hashPassword(password)
    const identity = new UserDTO(user)
    this.verifiedLogins.set(identity, { id: user.id, revision: user.authRevision, upgradedHash })
    return identity
  }

  async login(identity: UserDTO) {
    const verified = this.verifiedLogins.get(identity)
    this.verifiedLogins.delete(identity)
    const reject = () => new UnauthorizedException('Invalid username or password. Please sign in again.')
    if (!verified) throw reject()
    return this.prisma.$transaction(async tx => {
      if (!await this.lockUser(tx, verified.id)) throw reject()
      const account = await tx.user.findUnique({
        where: { id: verified.id },
        select: { id: true, username: true, showName: true, role: true, rating: true,
          showInLeaderboard: true, authRevision: true },
      })
      if (!account || account.authRevision !== verified.revision) throw reject()
      if (verified.upgradedHash) {
        const changed = await tx.user.updateMany({
          where: { id: verified.id, authRevision: verified.revision },
          data: { password: verified.upgradedHash },
        })
        if (changed.count !== 1) throw reject()
      }
      const user = new UserDTO(account)
      const token = await this.generateToken(tx, user)
      return { token, user }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
  }

  async findOneByRID(rid: string) {
    return this.prisma.refreshToken.findFirst({
      where: { id: rid, used: false, expiryDate: { gt: new Date() } },
    })
  }

  private signAccessToken(user: UserDTO, jwtId: string, issuedAt: Date, sessionId: string) {
    return this.jwtService.sign({
      id: user.id,
      username: user.username,
      showName: user.showName,
      role: user.role,
      rating: user.rating,
      showInLeaderboard: user.showInLeaderboard,
      iat: Math.floor(issuedAt.getTime() / 1000),
      // The root RID is a credential; publish only its non-secret hash.
      sid: createHash('sha256').update(sessionId).digest('hex'),
      rg: issuedAt.getTime(),
    }, { jwtid: jwtId })
  }

  private async generateToken(tx: Prisma.TransactionClient, user: UserDTO) {
    const jwtId = uuidv4()
    const id = uuidv4()
    const expiryDate = new Date()
    expiryDate.setDate(expiryDate.getDate() + 2)
    const issuedAt = new Date()
    const accessToken = this.signAccessToken(user, jwtId, issuedAt, id)
    const refreshToken = await tx.refreshToken.create({
      data: { userId: user.id, jwtId, expiryDate, id, sessionId: id, creationDate: issuedAt },
    })
    return { accessToken, refreshToken: { id: refreshToken.id, expiryDate: refreshToken.expiryDate, family: createHash('sha256').update(id).digest('hex'), generation: issuedAt.getTime() } }
  }

  // Account edits already lock this user row before revoking tokens. Use the
  // same lock order for rotation and logout, including across API processes.
  private async lockUser(tx: Prisma.TransactionClient, userId: number) {
    const rows = await tx.$queryRaw<Array<{ id: number }>>`
      SELECT id FROM "user" WHERE id=${userId} FOR UPDATE`
    return rows.length === 1
  }

  async refreshSession(rid: string, jwtId: string, userId: number) {
    if (typeof rid !== 'string' || !rid || rid.length > 128 ||
        typeof jwtId !== 'string' || !jwtId || jwtId.length > 128 ||
        !Number.isSafeInteger(userId) || userId < 1 || userId > 2147483647)
      throw new ForbiddenException('Invalid refresh session.')

    return this.prisma.$transaction(async tx => {
      if (!await this.lockUser(tx, userId))
        throw new ForbiddenException('Account is no longer available.')
      const row = await tx.refreshToken.findUnique({ where: { id: rid } })
      const now = new Date()
      const reject = () => new ForbiddenException('Refresh session expired, revoked or invalid.')
      if (!row || row.userId !== userId || !row.expiryDate || !row.jwtId ||
          (row.used === false && row.expiryDate <= now))
        throw reject()
      // Legacy active sessions become their own family on first rotation.
      const sessionId = row.sessionId ?? row.id
      const family = { userId, OR: [{ sessionId }, { id: sessionId }] }
      const current = await tx.refreshToken.findFirst({
        where: { ...family, used: false, expiryDate: { gt: now } },
      })
      if (!current?.jwtId || !current.expiryDate) throw reject()

      if (row.used !== false) {
        // Lost response recovery: require the exact consumed pair and its
        // immediate successor, still live, within a bounded replay window.
        if (row.jwtId !== jwtId || row.successorId !== current.id ||
            !row.rotatedAt || now.getTime() - row.rotatedAt.getTime() > RECOVERY_MS)
          throw reject()
      } else {
        if (row.id !== current.id) throw reject()
        if (row.jwtId !== jwtId) {
          // A stale signed access token plus the CURRENT RID is allowed only
          // if the token belongs to this same session family, not just this user.
          const ancestor = await tx.refreshToken.findFirst({
            where: { ...family, jwtId, used: true, rotatedAt: { not: null } },
            select: { id: true },
          })
          if (!ancestor) throw reject()
        }
      }
      const account = await tx.user.findUnique({
        where: { id: userId },
        select: { id: true, username: true, showName: true, role: true, rating: true, showInLeaderboard: true },
      })
      if (!account) throw reject()
      const user = new UserDTO(account)

      // For a retry or mixed cookie pair, return the existing rotation rather
      // than consuming another RID. Preserve its original access-token lifetime.
      if (row.used !== false || row.jwtId !== jwtId) {
        // If the current access token is already expired, a consumed RID
        // must not extend it. A current RID may perform a new rotation below.
        if (Math.floor(current.creationDate.getTime() / 1000) + ACCESS_TOKEN_TTL_SECONDS > Math.floor(now.getTime() / 1000)) {
          const accessToken = this.signAccessToken(user, current.jwtId, current.creationDate, sessionId)
          return { user, token: { accessToken, refreshToken: { id: current.id, expiryDate: current.expiryDate, family: createHash('sha256').update(sessionId).digest('hex'), generation: current.creationDate.getTime() } } }
        }
        if (row.used !== false) throw reject()
      }

      const successorId = uuidv4()
      const successorJwtId = uuidv4()
      const expiryDate = new Date(now)
      expiryDate.setDate(expiryDate.getDate() + 2)
      // Persist a strictly increasing version even for rotations in one millisecond.
      const issuedAt = new Date(Math.max(now.getTime(), current.creationDate.getTime() + 1))
      const accessToken = this.signAccessToken(user, successorJwtId, issuedAt, sessionId)
      const consumed = await tx.refreshToken.updateMany({
        where: { id: current.id, used: false, expiryDate: { gt: now } },
        data: { used: true, sessionId, successorId, rotatedAt: now },
      })
      if (consumed.count !== 1) throw reject()
      const successor = await tx.refreshToken.create({
        data: { id: successorId, userId, jwtId: successorJwtId, sessionId, expiryDate, creationDate: issuedAt },
      })
      return { user, token: { accessToken, refreshToken: { id: successor.id, expiryDate: successor.expiryDate, family: createHash('sha256').update(sessionId).digest('hex'), generation: issuedAt.getTime() } } }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
  }

  async resolveAccessIdentity(payload: Record<string, unknown>) {
    if (!Number.isSafeInteger(payload.id) || Number(payload.id) < 1 || Number(payload.id) > 2147483647 || typeof payload.jti !== 'string') {
      throw new UnauthorizedException()
    }
    // Recheck current identity and revocation together; never cache authorization.
    const users = await this.prisma.$queryRaw<Array<Pick<User, 'id' | 'username' | 'showName' | 'role' | 'rating' | 'showInLeaderboard'>>>`
      SELECT U.id,U.username,U."showName",U.role,U.rating,U."showInLeaderboard" FROM "user" U
      WHERE U.id=${Number(payload.id)} AND EXISTS (
        SELECT 1 FROM "refreshToken" R WHERE R."userId"=U.id
        AND R."jwtId"=${payload.jti} AND R.used=false AND R."expiryDate">now()
      ) LIMIT 1`
    if (!users[0]) throw new UnauthorizedException()
    return new UserDTO(users[0])
  }

  async revokeSession(rid?: string, binding?: { family: string } | { legacyJti: string }) {
    if (typeof rid !== 'string' || !rid || rid.length > 128) return
    await this.prisma.$transaction(async tx => {
      // RID ownership is immutable; re-read after acquiring the user lock
      // because a refresh may have assigned its family in the meantime.
      const before = await tx.refreshToken.findUnique({ where: { id: rid } })
      if (!before?.userId || !await this.lockUser(tx, before.userId)) return
      const row = await tx.refreshToken.findUnique({ where: { id: rid } })
      if (!row || row.userId !== before.userId) return
      const sessionId = row.sessionId ?? row.id
      if (binding && ('family' in binding
        ? createHash('sha256').update(sessionId).digest('hex') !== binding.family
        : row.jwtId !== binding.legacyJti))
        throw new ForbiddenException('Session changed; sign-out cancelled.')
      await tx.refreshToken.updateMany({
        where: { userId: row.userId, used: false, OR: [{ sessionId }, { id: sessionId }] },
        data: { used: true },
      })
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted })
  }

  isRefreshTokenLinkedToToken(refreshToken: RefreshToken, jwtId: string) {
    if (!refreshToken) return false
    if (refreshToken.jwtId != jwtId) return false
    return true
  }

  isRefreshTokenExpired(refreshToken: RefreshToken) {
    const now = new Date()
    if (!refreshToken?.expiryDate) return false
    if (refreshToken.expiryDate < now) return false
    return true
  }

  isRefreshTokenUsed(refreshToken: RefreshToken) {
    if (refreshToken.used) return false
    return true
  }
}
