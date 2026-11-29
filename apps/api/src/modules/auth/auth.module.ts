import { Module } from '@nestjs/common'
import { JwtModule } from '@nestjs/jwt'
import { PassportModule } from '@nestjs/passport'
import { environment } from 'src/env'

import { UserModule } from '../user/user.module'
import { AuthController } from './auth.controller'
import { ACCESS_TOKEN_TTL_SECONDS, AuthService } from './auth.service'
import { JwtRefreshTokenStrategy } from './jwt.refreshtoken.strategy'
import { JwtStrategy } from './jwt.strategy'
import { LocalStrategy } from './local.strategy'

@Module({
  imports: [
    PassportModule,
    UserModule,
    JwtModule.register({
      secret: environment.JWT_SECRET,
      signOptions: { expiresIn: ACCESS_TOKEN_TTL_SECONDS },
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    LocalStrategy,
    JwtStrategy,
    JwtRefreshTokenStrategy,
  ],
  exports: [AuthService],
})
export class AuthModule {}
