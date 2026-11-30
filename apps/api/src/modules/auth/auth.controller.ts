import { Controller, Get, Post, Req, Res, UseGuards, HttpCode, ServiceUnavailableException, BadRequestException } from '@nestjs/common'
import {
  TsRestHandler,
  nestControllerContract,
  tsRestHandler,
} from '@ts-rest/nest'
import type { CookieOptions, Request, Response } from 'express'
import { AuthGuard } from '@nestjs/passport'
import { AccessState } from 'src/core/constants'
import { OfflineAccess } from 'src/core/decorators/offline-mode.decorator'
import { User } from 'src/core/decorators/user.decorator'
import { environment } from 'src/env'

import { authRouter, REFRESH_FAMILY_COOKIE, REFRESH_FAMILY_MAX_AGE_SECONDS, refreshCookieName, refreshCookieVersions, selectRefreshCookie } from '@otog/contract'

import { Public } from '../../core/decorators/isPublic.decorator'
import { JwtRefreshTokenAuthGuard } from '../../core/guards/jwt-refreshtoken-auth.guard'
import { LocalAuthGuard } from '../../core/guards/local-auth.guard'
import { UserDTO } from '../user/dto/user.dto'
import { AuthService } from './auth.service'
import { AuthResDTO } from './dto/auth.dto'

const c = nestControllerContract(authRouter)

@Public()
@Controller()
export class AuthController {
  constructor(private authService: AuthService) {}

  private cookieScope(req: Request): CookieOptions {
    return {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure || req.headers['x-forwarded-proto'] === 'https',
      path: '/',
      domain: environment.COOKIE_DOMAIN,
    }
  }

  private writeRefreshCookies(res: Response, token: Awaited<ReturnType<AuthService['login']>>['token'], login = false) {
    const { id, expiryDate, family, generation } = token.refreshToken
    const name = refreshCookieName(family, generation)
    const scope = this.cookieScope(res.req)
    const options = { ...scope, expires: expiryDate ?? undefined }
    res.cookie('RID', id, options).cookie(name, id, options)
    if (login) res.cookie(REFRESH_FAMILY_COOKIE, family, { ...scope, maxAge: REFRESH_FAMILY_MAX_AGE_SECONDS * 1000 })
    for (const old of refreshCookieVersions(res.req.cookies ?? {}))
      if (login ? old.name !== name : old.family === family && old.generation < generation)
        res.clearCookie(old.name, scope)
    return res
  }

  @TsRestHandler(c.register)
  register() {
    return tsRestHandler(c.register, async ({ body }) => {
      const result = await this.authService.signup(body)
      return { status: 201, body: { message: result.message } }
    })
  }

  @UseGuards(LocalAuthGuard)
  @OfflineAccess(AccessState.Public)
  @Post('/auth/login')
  @HttpCode(200)
  async login(@User() userData: UserDTO, @Res() res: Response) {
    const { token, user } = await this.authService.login(userData)
    const authResDTO = new AuthResDTO()
    authResDTO.user = user
    authResDTO.accessToken = token.accessToken
    res.setHeader('Cache-Control', 'no-store')
    return this.writeRefreshCookies(res, token, true).json(authResDTO)
  }

  @UseGuards(JwtRefreshTokenAuthGuard)
  @OfflineAccess(AccessState.Public)
  // Like login, this handler writes its response directly. A ts-rest handler
  // would try to invoke that response as a function after it has been sent.
  @Get('/auth/refresh/token')
  async refreshToken(@User() rotation: Awaited<ReturnType<AuthService['refreshSession']>>, @Res() res: Response) {
    const { token, user } = rotation
    res.setHeader('Cache-Control', 'no-store')
    const authResDTO = new AuthResDTO()
    authResDTO.user = user
    authResDTO.accessToken = token.accessToken
    return this.writeRefreshCookies(res, token).json(authResDTO)
  }

  // Unlike public routes, this endpoint requires a current, unrevoked
  // bearer. The explicit Passport guard cannot accept anonymous requests.
  @UseGuards(AuthGuard('jwt'))
  @OfflineAccess(AccessState.Public)
  @Get('/auth/session')
  session(@Res() res: Response) {
    res.setHeader('Cache-Control', 'private, no-store')
    return res.status(204).send()
  }

  @OfflineAccess(AccessState.Authenticated)
  @Post('/auth/logout')
  async logout(@Res() res: Response, @Req() req: Request) {
    const selected = selectRefreshCookie(req.cookies ?? {})
    if (selected.ambiguous) throw new ServiceUnavailableException('Session revocation unavailable; retry sign-out.')
    const family = req.body?.family
    const legacyJti = req.body?.legacyJti
    let binding: { family: string } | { legacyJti: string } | undefined
    if (family !== undefined || legacyJti !== undefined) {
      if (typeof family === 'string' && /^[a-f0-9]{64}$/.test(family) && legacyJti === undefined)
        binding = { family }
      else if (family === undefined && typeof legacyJti === 'string' && legacyJti.length > 0 && legacyJti.length <= 128)
        binding = { legacyJti }
      else throw new BadRequestException('Invalid sign-out binding.')
    }
    await this.authService.revokeSession(selected.rid, binding)
    const scope = this.cookieScope(req)
    res.clearCookie('RID', scope).clearCookie(REFRESH_FAMILY_COOKIE, scope)
    for (const version of refreshCookieVersions(req.cookies ?? {})) res.clearCookie(version.name, scope)
    return res.status(200).send({})
  }
}
