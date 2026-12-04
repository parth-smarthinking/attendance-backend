import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import type { Env } from '../../config/env.validation';
import { DevicesModule } from '../devices/devices.module';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { loadJwtKeys } from './jwt-keys';
import { OtpService } from './otp.service';
import { PasswordService } from './password.service';
import { TokenService } from './token.service';

/**
 * Global so the app-wide JwtAuthGuard can inject TokenService, and so the users
 * module can call TokenService.revokeAllForUser / PasswordService.
 */
@Global()
@Module({
  imports: [
    DevicesModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>) => {
        const { privateKey, publicKey } = loadJwtKeys({
          JWT_PRIVATE_KEY_PATH: config.get('JWT_PRIVATE_KEY_PATH', { infer: true }),
          JWT_PUBLIC_KEY_PATH: config.get('JWT_PUBLIC_KEY_PATH', { infer: true }),
          JWT_PRIVATE_KEY_B64: config.get('JWT_PRIVATE_KEY_B64', { infer: true }),
          JWT_PUBLIC_KEY_B64: config.get('JWT_PUBLIC_KEY_B64', { infer: true }),
        });
        return {
          privateKey,
          publicKey,
          signOptions: {
            algorithm: 'RS256',
            issuer: config.get('JWT_ISSUER', { infer: true }),
            audience: config.get('JWT_AUDIENCE', { infer: true }),
          },
          verifyOptions: {
            algorithms: ['RS256'],
            issuer: config.get('JWT_ISSUER', { infer: true }),
            audience: config.get('JWT_AUDIENCE', { infer: true }),
          },
        };
      },
    }),
  ],
  controllers: [AuthController],
  providers: [AuthService, OtpService, PasswordService, TokenService],
  exports: [TokenService, PasswordService],
})
export class AuthModule {}
