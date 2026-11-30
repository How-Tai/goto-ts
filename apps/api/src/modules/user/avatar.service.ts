import {
  BadRequestException,
  ConflictException,
  HttpException,
  OnModuleInit,
  OnModuleDestroy,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common'
import { createHash, randomUUID } from 'node:crypto'

import { PrismaService } from '../../core/database/prisma.service'
import type { Prisma } from '@otog/database'

type Avatar = { publicId: string; version: number; cloudName: string }
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024

export function imageDimensions(bytes: Buffer) {
  let width = 0
  let height = 0
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    if (bytes.toString('ascii', 12, 16) !== 'IHDR') throw new BadRequestException('Invalid PNG image.')
    width = bytes.readUInt32BE(16)
    height = bytes.readUInt32BE(20)
  } else if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216) {
    let offset = 2
    while (offset + 4 <= bytes.length) {
      if (bytes[offset++] !== 255) break
      while (bytes[offset] === 255) offset++
      const marker = bytes[offset++]
      if (marker === undefined) break
      if (marker === 217 || marker === 218) break
      if (marker === 1 || (marker >= 208 && marker <= 215)) continue
      if (offset + 2 > bytes.length) break
      const length = bytes.readUInt16BE(offset)
      if (length < 2 || offset + length > bytes.length) break
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker) && length >= 8) {
        height = bytes.readUInt16BE(offset + 3)
        width = bytes.readUInt16BE(offset + 5)
        break
      }
      offset += length
    }
  }
  if (!width || !height) throw new BadRequestException('Choose a valid JPG or PNG image.')
  if (width > 8192 || height > 8192 || width * height > 20_000_000) {
    throw new BadRequestException('Image dimensions are too large (maximum 20 megapixels).')
  }
  return { width, height }
}

export function signCloudinary(params: Record<string, string>, secret: string) {
  const canonical = Object.keys(params).sort().map((key) => `${key}=${params[key]}`).join('&')
  return createHash('sha1').update(canonical + secret).digest('hex')
}

@Injectable()
export class AvatarService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AvatarService.name)
  private readonly active = new Set<number>()
  private readonly lastChange = new Map<number, number>()
  private cleanupTimer?: ReturnType<typeof setInterval>
  private collecting = false

  constructor(private readonly prisma: PrismaService) {}

  onModuleInit() {
    this.cleanupTimer = setInterval(() => {
      void this.collectRetirements().catch(() => this.logger.warn('Avatar retirement sweep failed; will retry.'))
    }, 60_000)
    this.cleanupTimer.unref()
  }

  onModuleDestroy() {
    if (this.cleanupTimer) clearInterval(this.cleanupTimer)
  }

  async assertUserExists(userId: number) {
    if (!await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true } })) {
      throw new NotFoundException('User not found.')
    }
  }

  private credentials() {
    const cloud = process.env.CLOUDINARY_CLOUD_NAME?.trim()
    const key = process.env.CLOUDINARY_API_KEY?.trim()
    const secret = process.env.CLOUDINARY_API_SECRET?.trim()
    if (!cloud || !/^[a-zA-Z0-9_-]+$/.test(cloud) || !key || !secret) {
      throw new ServiceUnavailableException('Profile-picture storage is not configured.')
    }
    return { cloud, key, secret }
  }

  // Avoid cross-instance stale active pointers. Reads are small indexed
  // lookups; browser-facing avatar responses remain no-store.
  private async record(userId: number, db: Pick<Prisma.TransactionClient, '$queryRaw'> = this.prisma): Promise<Avatar | null> {
    const rows = await db.$queryRaw<Avatar[]>`
      SELECT "publicId", "version", "cloudName" FROM "otogUserAvatar" WHERE "userId" = ${userId}`
    return rows[0] ?? null
  }

  private async lockUser(tx: Prisma.TransactionClient, userId: number) {
    const rows = await tx.$queryRaw<Array<{id:number}>>`SELECT id FROM "user" WHERE id=${userId} FOR UPDATE`
    if (!rows.length) throw new NotFoundException('User not found.')
  }

  // Every successful activation or removal advances a durable mutation token,
  // including removal of an already empty avatar. A pointer alone is vulnerable
  // to absent -> present -> absent (ABA) changes across API instances.
  private async revision(userId: number, db: Pick<Prisma.TransactionClient, '$queryRaw'> = this.prisma) {
    const [row] = await db.$queryRaw<Array<{revision:string}>>`
      SELECT revision FROM "otogAvatarMutation" WHERE "userId"=${userId}`
    return row?.revision ?? null
  }

  private async advanceRevision(tx: Prisma.TransactionClient, userId: number) {
    await tx.$executeRaw`INSERT INTO "otogAvatarMutation" ("userId",revision)
      VALUES (${userId},${randomUUID()})
      ON CONFLICT ("userId") DO UPDATE SET revision=EXCLUDED.revision`
  }

  async get(userId: number, size: 'default' | 'small') {
    const avatar = await this.record(userId)
    if (!avatar) return { url: null }
    const transform = size === 'small' ? 'c_fill,w_32,h_32,q_auto,f_auto' : 'q_auto,f_auto'
    const encodedId = avatar.publicId.split('/').map(encodeURIComponent).join('/')
    return { url: `https://res.cloudinary.com/${encodeURIComponent(avatar.cloudName)}/image/upload/${transform}/v${avatar.version}/${encodedId}.jpg` }
  }

  private begin(userId: number) {
    if (this.active.has(userId) || this.active.size >= 3) {
      throw new HttpException('An image operation is in progress. Try again shortly.', 429)
    }
    if ((this.lastChange.get(userId) ?? 0) > Date.now() - 10_000) {
      throw new HttpException('Wait 10 seconds between picture changes.', 429)
    }
    this.active.add(userId)
  }

  private async call(action: 'upload' | 'destroy', params: Record<string, string>, bytes?: Buffer) {
    const { cloud, key, secret } = this.credentials()
    const form = new FormData()
    for (const [name, value] of Object.entries(params)) form.set(name, value)
    form.set('api_key', key)
    form.set('signature', signCloudinary(params, secret))
    if (bytes) form.set('file', new Blob([new Uint8Array(bytes)]), 'avatar-image')
    try {
      const response = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/image/${action}`, {
        method: 'POST', body: form, signal: AbortSignal.timeout(30_000),
      })
      if (!response.ok) {
        if (response.status === 400 && action === 'upload') throw new BadRequestException('The image could not be processed. Choose another JPG or PNG.')
        throw new ServiceUnavailableException('Cloud image storage is unavailable. Try again later.')
      }
      return await response.json() as { public_id?: string; version?: number; format?: string; resource_type?: string; result?: string }
    } catch (error) {
      if (error instanceof HttpException) throw error
      throw new ServiceUnavailableException('Cloud image storage did not respond. Try again later.')
    }
  }

  private async destroy(avatar: Avatar) {
    const { cloud } = this.credentials()
    if (avatar.cloudName !== cloud || !avatar.publicId.startsWith('otog-avatars/user-')) {
      throw new ServiceUnavailableException('Picture belongs to a different storage environment.')
    }
    const result = await this.call('destroy', { public_id: avatar.publicId, invalidate: 'true', timestamp: `${Math.floor(Date.now() / 1000)}` })
    if (!['ok', 'not found'].includes(result.result ?? '')) throw new ServiceUnavailableException('Could not remove the previous picture.')
  }

  // Remote deletion is idempotent and never happens before the durable
  // reference is retired. The queue is independent of the user FK, so
  // account deletion also retains cleanup work. Failed remote/DB operations
  // leave the queue entry for another sweep.
  async collectRetirements(limit = 3) {
    if (this.collecting) return
    let cloud: string
    try { cloud = this.credentials().cloud } catch { return }
    this.collecting = true
    try {
      for (let i = 0; i < limit; i++) {
        const found = await this.prisma.$transaction(async tx => {
          const [asset] = await tx.$queryRaw<Array<{cloudName:string;publicId:string}>>`
            SELECT "cloudName","publicId" FROM "otogAvatarRetirement"
            WHERE "cloudName"=${cloud} AND "dueAt"<=now()
              AND ("activationDeadline" IS NULL OR "activationDeadline"<=now())
            ORDER BY "dueAt","publicId" LIMIT 1 FOR UPDATE SKIP LOCKED`
          if (!asset) return false
          const active = await tx.$queryRaw<Array<{active:number}>>`
            SELECT 1 AS active FROM "otogUserAvatar"
            WHERE "cloudName"=${asset.cloudName} AND "publicId"=${asset.publicId}`
          if (!active.length) {
            try {
              await this.destroy({ ...asset, version: 0 })
            } catch {
              await tx.$executeRaw`UPDATE "otogAvatarRetirement" SET "dueAt"=now()+interval '5 minutes'
                WHERE "cloudName"=${asset.cloudName} AND "publicId"=${asset.publicId}`
              return true
            }
          }
          await tx.$executeRaw`DELETE FROM "otogAvatarRetirement"
            WHERE "cloudName"=${asset.cloudName} AND "publicId"=${asset.publicId}`
          return true
        }, { timeout: 40_000 })
        if (!found) break
      }
    } finally { this.collecting = false }
  }

  private changed(userId: number) {
    this.lastChange.set(userId, Date.now())
    if (this.lastChange.size > 2000) {
      for (const [id, at] of this.lastChange) if (at < Date.now() - 60_000) this.lastChange.delete(id)
    }
  }

  async upload(userId: number, bytes: Buffer | undefined) {
    if (!bytes?.length || bytes.length > MAX_AVATAR_BYTES) throw new BadRequestException('Choose a JPG or PNG no larger than 2 MB.')
    imageDimensions(bytes)
    const { cloud } = this.credentials()
    this.begin(userId)
    try {
      const expected = await this.revision(userId)
      const publicId = `otog-avatars/user-${userId}/${randomUUID()}`
      // Journal the unique prospective ID before contacting Cloudinary.
      // A grace period covers the bounded remote request and commit; if the
      // process stalls longer, the collector may retire it and activation fails.
      await this.prisma.$executeRaw`INSERT INTO "otogAvatarRetirement" ("cloudName","publicId","dueAt","activationDeadline")
        VALUES (${cloud},${publicId},now()+interval '10 minutes',now()+interval '10 minutes')`
      const result = await this.call('upload', {
        public_id: publicId, overwrite: 'false', timestamp: `${Math.floor(Date.now() / 1000)}`,
        transformation: 'c_fill,g_auto,w_640,h_640/q_auto/f_jpg/fl_strip_profile',
      }, bytes)
      if (result.public_id !== publicId || result.resource_type !== 'image' || result.format !== 'jpg' || !Number.isSafeInteger(result.version) || result.version! <= 0) {
        throw new ServiceUnavailableException('Unexpected image-storage response.')
      }
      try {
        await this.prisma.$transaction(async tx => {
          await this.lockUser(tx,userId)
          const current = await this.revision(userId,tx)
          if (current !== expected)
            throw new ConflictException('Picture changed during upload. Please try again.')
          // Synchronize activation with cleanup. Eligibility expires
          // irreversibly before any remote delete is allowed, even if its
          // database transaction rolls back or its retry time is advanced.
          const intent = await tx.$queryRaw<Array<{publicId:string}>>`
            SELECT "publicId" FROM "otogAvatarRetirement"
            WHERE "cloudName"=${cloud} AND "publicId"=${publicId}
              AND "activationDeadline">clock_timestamp() FOR UPDATE`
          if (!intent.length) throw new ConflictException('Picture upload expired. Please try again.')
          await tx.$executeRaw`
            INSERT INTO "otogUserAvatar" ("userId", "publicId", "version", "cloudName")
            VALUES (${userId}, ${publicId}, ${result.version!}, ${cloud})
            ON CONFLICT ("userId") DO UPDATE SET "publicId"=EXCLUDED."publicId", "version"=EXCLUDED."version", "cloudName"=EXCLUDED."cloudName", "updatedAt"=now()`
          await this.advanceRevision(tx,userId)
          // The migration's trigger queues the previous pointer atomically.
          // Remove only the new asset's intent in the same transaction.
          await tx.$executeRaw`DELETE FROM "otogAvatarRetirement" WHERE "cloudName"=${cloud} AND "publicId"=${publicId}`
        })
      } catch (error) {
        if (error instanceof HttpException) throw error
        // Commit outcome may be unknown. Never destroy here: the durable
        // journal distinguishes a committed active asset from a failed upload.
        throw new ServiceUnavailableException('Could not confirm the picture update. Please refresh and try again.')
      }
      this.changed(userId)
      return await this.get(userId, 'default')
    } finally { this.active.delete(userId) }
  }

  async remove(userId: number) {
    this.begin(userId)
    try {
      await this.prisma.$transaction(async tx => {
        await this.lockUser(tx,userId)
        // The trigger journals the old ID before commit. Cloudinary failure
        // cannot leave a committed avatar pointer referencing a deleted image.
        await tx.$executeRaw`DELETE FROM "otogUserAvatar" WHERE "userId"=${userId}`
        await this.advanceRevision(tx,userId)
      })
      this.changed(userId)
      return { url: null }
    } finally { this.active.delete(userId) }
  }
}
