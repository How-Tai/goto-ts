import { ForbiddenException, Injectable } from '@nestjs/common'
import { PassportStrategy } from '@nestjs/passport'
import { Request } from 'express'
import { ExtractJwt, Strategy } from 'passport-jwt'
import { environment } from 'src/env'

import { AuthService } from './auth.service'
import { selectRefreshCookie } from '@otog/contract'
import { JwtPayloadDTO } from './dto/auth.dto'

@Injectable()
export class JwtRefreshTokenStrategy extends PassportStrategy(
  Strategy,
  'jwt-refreshtoken'
) {
  constructor(private authService: AuthService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: true,
      secretOrKey: environment.JWT_SECRET,
      algorithms: ['HS256'],
      passReqToCallback: true,
    })
  }

  async validate(req: Request, payload: JwtPayloadDTO) {
    const refreshTokenId = selectRefreshCookie(req.cookies ?? {}).rid
    if (!refreshTokenId) {
      throw new ForbiddenException('No refresh token')
    }
    if (!payload) {
      throw new ForbiddenException('No access token')
    }
    const { jti, id } = payload
    // Passport has verified the signature. All stateful checks and rotation
    // happen atomically in the service; the handler only serializes the result.
    return this.authService.refreshSession(refreshTokenId, jti!, id!)
  }
}
