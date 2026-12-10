import { Controller, Get, Inject, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { AppException } from '../../common/errors/app.exception';
import type { Env } from '../../config/env.validation';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { ConsoleSmsProvider } from '../../infra/sms/console-sms.provider';
import { SMS_PROVIDER, type SmsProvider } from '../../infra/sms/sms.provider';
import { SettingsService } from '../settings/settings.service';

/**
 * DEV ONLY: the OTPs the console SMS provider "sent", so testers can sign in
 * without reading the server log. Super Admin only, and only while
 * SMS_PROVIDER=console outside production (env validation already refuses
 * console SMS in production). With a real SMS provider this returns 404.
 */
@ApiTags('system')
@ApiBearerAuth()
@Controller('dev/otps')
export class DevOtpController {
  constructor(
    @Inject(SMS_PROVIDER) private readonly sms: SmsProvider,
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly config: ConfigService<Env, true>,
  ) {}

  @Roles('SUPER_ADMIN') @Get()
  async list() {
    if (!(this.sms instanceof ConsoleSmsProvider) || this.config.get('NODE_ENV', { infer: true }) === 'production') {
      throw new AppException('NOT_FOUND', 'Development OTPs are only shown while SMS is in console (development) mode');
    }
    const recent = [...this.sms.recent];
    const expirySec = await this.settings.get('otp_expiry_s');
    const users = await this.prisma.user.findMany({
      where: { phone: { in: [...new Set(recent.map(r => r.phone))] } },
      select: { phone: true, fullName: true, employeeCode: true },
    });
    const byPhone = new Map(users.map(u => [u.phone, u]));
    const now = Date.now();
    return {
      data: recent.map(r => {
        const u = byPhone.get(r.phone);
        const expiresAt = new Date(r.sentAt.getTime() + expirySec * 1000);
        return {
          phone: r.phone,
          otp: r.otp,
          sent_at: r.sentAt.toISOString(),
          expires_at: expiresAt.toISOString(),
          expired: expiresAt.getTime() <= now,
          // Only the newest OTP per phone can still be used.
          latest: recent.find(x => x.phone === r.phone) === r,
          user: u ? { full_name: u.fullName, employee_code: u.employeeCode } : null,
        };
      }),
    };
  }
}

@Module({ controllers: [DevOtpController] })
export class DevOtpModule {}
