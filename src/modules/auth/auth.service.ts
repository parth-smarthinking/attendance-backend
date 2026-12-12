import { Inject, Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import type { User } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { REDIS } from '../../infra/redis/redis.module';
import { AppException } from '../../common/errors/app.exception';
import { opaqueToken } from '../../common/utils/crypto';
import { toE164 } from '../../common/utils/phone';
import type { RequestMeta } from '../../common/utils/request';
import { datedShiftInclude, resolveShiftAssignment } from '../shifts/shift-resolver.service';
import { businessDateString, dateOnly } from '../../common/utils/time';
import { AuditService } from '../audit/audit.service';
import { DeviceRegistrationService } from '../devices/device-registration.service';
import { SettingsService } from '../settings/settings.service';
import {
  MFA_CHALLENGE_TTL_S,
  PASSWORD_LOCK_S,
  PASSWORD_MAX_FAILS,
  RedisKeys,
  WEB_ROLES,
} from './auth.constants';
import type { OtpVerifyDto, WebLoginDto, WebLoginOtpDto } from './dto/auth.dto';
import { OtpService } from './otp.service';
import { PasswordService } from './password.service';
import { TokenService, type IssuedTokens } from './token.service';

const isWebRole = (role: User['role']) => (WEB_ROLES as readonly string[]).includes(role);

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly otp: OtpService,
    private readonly passwords: PasswordService,
    private readonly tokens: TokenService,
    private readonly devices: DeviceRegistrationService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  // ------------------------------------------------------------ mobile OTP ---

  /** POST /auth/otp/send. Same answer for known and unknown numbers (AUTH-04). */
  async sendOtp(rawPhone: string, pushToken?: string) {
    const phone = this.normalisePhone(rawPhone);
    const user = await this.prisma.user.findUnique({
      where: { phone },
      select: { status: true, deletedAt: true },
    });
    const deliver = !!user && user.status === 'ACTIVE' && !user.deletedAt;
    return this.otp.send(phone, deliver, pushToken);
  }

  /** POST /auth/otp/verify: verify OTP, register the phone, issue tokens. */
  async verifyOtp(dto: OtpVerifyDto, meta: RequestMeta) {
    let user: User | null = null;
    try {
      const phone = this.normalisePhone(dto.phone);
      await this.settings.requireAppVersion(meta.appVersion ?? dto.device.app_version);
      await this.otp.verify(phone, dto.otp);
      user = await this.prisma.user.findUnique({ where: { phone } });
      if (!user || user.deletedAt) throw new AppException('OTP_INVALID', 'Wrong OTP');
      if (user.status !== 'ACTIVE') throw new AppException('USER_INACTIVE', 'Your account is deactivated');

      const device = await this.devices.registerOnLogin(
        user.id,
        {
          deviceUid: dto.device.device_uid,
          platform: dto.device.platform,
          model: dto.device.model,
          osVersion: dto.device.os_version,
          appVersion: dto.device.app_version,
          isRooted: dto.device.is_rooted,
          isEmulator: dto.device.is_emulator,
        },
        meta,
      );

      const tokens = await this.tokens.issueForLogin(user, device.id, meta);
      await this.afterLogin(user, 'otp', meta);
      return { ...tokens, user: this.publicUser(user), device_status: device.status };
    } catch (err) {
      await this.failedLogin('otp', user, err, meta);
      throw err;
    }
  }

  async mobileConfig() {
    return {
      min_app_version: await this.settings.get('min_app_version'),
      privacy_policy_version: await this.settings.get('privacy_policy_version'),
      privacy_policy_url: await this.settings.get('privacy_policy_url') || null,
    };
  }

  // ------------------------------------------------------------- web login ---

  /**
   * POST /auth/login (AUTH-06). Email + password for web roles. When the user
   * has MFA on, the password step returns an mfa_token and an OTP is sent to
   * their mobile; POST /auth/login/otp finishes the login.
   */
  async webLogin(dto: WebLoginDto, meta: RequestMeta) {
    let user: User | null = null;
    try {
      const email = dto.email.trim().toLowerCase();
      const failsKey = RedisKeys.passwordFails(email);

      const fails = Number((await this.redis.get(failsKey)) ?? 0);
      if (fails >= PASSWORD_MAX_FAILS) {
        const ttl = await this.redis.ttl(failsKey);
        throw new AppException('RATE_LIMITED', 'Too many failed logins. Try again later.', {
          retry_after: ttl > 0 ? ttl : PASSWORD_LOCK_S,
        });
      }

      user = await this.prisma.user.findUnique({ where: { email } });
      const passwordOk = await this.passwords.verify(dto.password, user?.passwordHash);

      if (!user || user.deletedAt || !passwordOk || !isWebRole(user.role)) {
        const n = await this.redis.incr(failsKey);
        if (n === 1) await this.redis.expire(failsKey, PASSWORD_LOCK_S);
        throw new AppException('INVALID_CREDENTIALS', 'Email or password is wrong');
      }
      await this.redis.del(failsKey);
      if (user.status !== 'ACTIVE') throw new AppException('USER_INACTIVE', 'Your account is deactivated');

      if (user.mfaEnabled) {
        const challenge = opaqueToken();
        await this.redis.set(RedisKeys.mfaChallenge(challenge), user.id, 'EX', MFA_CHALLENGE_TTL_S);
        const sent = await this.otp.send(user.phone, true);
        return { mfa_required: true as const, mfa_token: challenge, ...sent };
      }

      const tokens = await this.tokens.issueForLogin(user, null, meta);
      await this.afterLogin(user, 'password', meta);
      return { mfa_required: false as const, ...tokens, user: this.publicUser(user) };
    } catch (err) {
      await this.failedLogin('password', user, err, meta);
      throw err;
    }
  }

  /** POST /auth/login/otp: second factor for web login. */
  async webLoginOtp(dto: WebLoginOtpDto, meta: RequestMeta) {
    let user: User | null = null;
    const key = RedisKeys.mfaChallenge(dto.mfa_token);
    try {
      const userId = await this.redis.get(key);
      if (!userId) throw new AppException('OTP_EXPIRED', 'Login step expired. Enter your password again.');
      user = await this.prisma.user.findUnique({ where: { id: userId } });
      if (!user || user.deletedAt || !user.mfaEnabled || !isWebRole(user.role)) throw new AppException('UNAUTHORIZED', 'Login step expired');
      if (user.status !== 'ACTIVE') throw new AppException('USER_INACTIVE', 'Your account is deactivated');
      await this.otp.verify(user.phone, dto.otp);
      if ((await this.redis.del(key)) !== 1) throw new AppException('OTP_EXPIRED', 'Login step expired');

      const tokens: IssuedTokens = await this.tokens.issueForLogin(user, null, meta);
      await this.afterLogin(user, 'password+otp', meta);
      return { mfa_required: false as const, ...tokens, user: this.publicUser(user) };
    } catch (err) {
      await this.failedLogin('password+otp', user, err, meta);
      if (err instanceof AppException && err.code === 'OTP_LOCKED') await this.redis.del(key);
      throw err;
    }
  }

  // --------------------------------------------------------------- session ---

  refresh(refreshToken: string, meta: RequestMeta) {
    return this.tokens.rotate(refreshToken, meta);
  }

  async logout(userId: string, refreshToken: string, meta: RequestMeta): Promise<void> {
    const revoked = await this.tokens.revokeSession(refreshToken, userId);
    if (revoked) {
      await this.audit.logSafe({ actorId: userId, action: 'LOGOUT', entityType: 'user', entityId: userId, meta });
    }
  }

  /** GET /auth/me: profile, role, assigned sites, current shift, device status. */
  /** POST /auth/consent (NFR-07): record acceptance of the current privacy policy version. Idempotent. */
  async acceptConsent(user: { id: string; role: User['role'] }, meta: RequestMeta) {
    const policyVersion = await this.settings.get('privacy_policy_version');
    const consent = await this.prisma.userConsent.upsert({
      where: { userId_policyVersion: { userId: user.id, policyVersion } },
      create: { userId: user.id, policyVersion, ipAddress: meta.ip ?? null },
      update: {},
      select: { acceptedAt: true },
    });
    await this.audit.logSafe({
      actorId: user.id, actorRole: user.role, action: 'CONSENT_ACCEPTED',
      entityType: 'user', entityId: user.id, after: { policy_version: policyVersion }, meta,
    });
    return { policy_version: policyVersion, accepted_at: consent.acceptedAt };
  }

  async me(userId: string, deviceId: string | null) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: {
        department: { select: { id: true, name: true, code: true } },
        manager: { select: { id: true, fullName: true, employeeCode: true } },
        siteAssignments: {
          include: { site: { select: { id: true, code: true, name: true, status: true, geofenceType: true } } },
          orderBy: { isPrimary: 'desc' },
        },
      },
    });

    const tz = await this.settings.get('timezone');
    const today = dateOnly(businessDateString(new Date(), tz));
    const shift = await this.prisma.userShift.findFirst({
      where: {
        userId,
        effectiveFrom: { lte: today },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }],
      },
      include: datedShiftInclude(today),
      orderBy: { effectiveFrom: 'desc' },
    });
    const device = deviceId
      ? await this.prisma.device.findUnique({ where: { id: deviceId }, select: { id: true, status: true, platform: true, model: true } })
      : null;
    const policyVersion = await this.settings.get('privacy_policy_version');
    const consent = await this.prisma.userConsent.findUnique({
      where: { userId_policyVersion: { userId, policyVersion } },
      select: { acceptedAt: true },
    });

    return {
      ...this.publicUser(user),
      phone: user.phone,
      email: user.email,
      designation: user.designation,
      is_attendance_tracked: user.isAttendanceTracked,
      department: user.department,
      manager: user.manager && {
        id: user.manager.id,
        full_name: user.manager.fullName,
        employee_code: user.manager.employeeCode,
      },
      sites: user.siteAssignments
        .filter((a) => a.site.status === 'ACTIVE')
        .map((a) => ({
          id: a.site.id,
          code: a.site.code,
          name: a.site.name,
          geofence_type: a.site.geofenceType,
          is_primary: a.isPrimary,
        })),
      shift: shift && this.shiftProfile(shift),
      app: await this.mobileConfig(),
      device: device && { id: device.id, status: device.status, platform: device.platform, model: device.model },
      device_status: device?.status ?? null,
      privacy_consent: { version: policyVersion, accepted_at: consent?.acceptedAt ?? null },
    };
  }

  // --------------------------------------------------------------- helpers ---

  private normalisePhone(raw: string): string {
    const phone = toE164(raw);
    if (!phone) {
      throw new AppException('VALIDATION_ERROR', 'Enter a valid mobile number', {
        fields: ['phone must be a valid mobile number'],
      });
    }
    return phone;
  }

  private shiftProfile(assignment: Parameters<typeof resolveShiftAssignment>[0] & { effectiveFrom: Date }) {
    const { shift, weekOffDays } = resolveShiftAssignment(assignment);
    return {
      id: shift.id, name: shift.name,
      start: shift.startTime.toISOString().slice(11, 16), end: shift.endTime.toISOString().slice(11, 16),
      grace_min: shift.graceMin, is_night_shift: shift.isNightShift, week_off_days: weekOffDays,
      effective_from: assignment.effectiveFrom.toISOString().slice(0, 10),
    };
  }

  private failedLogin(channel: string, user: User | null, err: unknown, meta: RequestMeta) {
    return this.audit.logSafe({
      actorId: user?.id, actorRole: user?.role,
      action: 'LOGIN_FAILED', entityType: 'user', entityId: user?.id,
      after: { channel, code: err instanceof AppException ? err.code : 'ERROR' },
      meta,
    });
  }

  private async afterLogin(user: User, channel: string, meta: RequestMeta): Promise<void> {
    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    await this.audit.logSafe({
      actorId: user.id,
      actorRole: user.role,
      action: 'LOGIN',
      entityType: 'user',
      entityId: user.id,
      after: { channel },
      meta,
    });
  }

  private publicUser(user: User) {
    return {
      id: user.id,
      full_name: user.fullName,
      employee_code: user.employeeCode,
      role: user.role,
    };
  }
}
