import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import { REDIS } from '../../infra/redis/redis.module';
import { SMS_PROVIDER, type SmsProvider } from '../../infra/sms/sms.provider';
import { AppException } from '../../common/errors/app.exception';
import { hmacHex, safeEqualHex, sixDigitOtp } from '../../common/utils/crypto';
import type { Env } from '../../config/env.validation';
import { SettingsService } from '../settings/settings.service';
import {
  OTP_LOCK_S,
  OTP_RESEND_AFTER_S,
  OTP_SEND_MAX_PER_WINDOW,
  OTP_SEND_WINDOW_S,
  RedisKeys,
} from './auth.constants';

/**
 * SMS OTP (AUTH-01..04). OTPs live only in Redis (BRD 6.4):
 *   otp:{phone}          hash { h: HMAC(phone:otp), a: wrong attempts }, TTL otp_expiry_s
 *   otp:lock:{phone}     set for 15 min after otp_max_attempts wrong tries
 *   otp:cooldown:{phone} 60 s resend timer
 *   otp:sends:{phone}    sends in the current 15-minute window (max 3)
 * The OTP itself is never stored, only its HMAC.
 */
@Injectable()
export class OtpService {
  private readonly secret: string;

  constructor(
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(SMS_PROVIDER) private readonly sms: SmsProvider,
    private readonly settings: SettingsService,
    config: ConfigService<Env, true>,
  ) {
    this.secret = config.get('OTP_HMAC_SECRET', { infer: true });
  }

  /**
   * Applies the send limits, then sends only if `deliver` is true. Callers pass
   * deliver=false for unknown / inactive numbers so the response is identical
   * and the number's existence is not revealed (AUTH-04).
   */
  async send(phone: string, deliver: boolean): Promise<{ expires_in: number; resend_after: number }> {
    await this.assertNotLocked(phone);

    const cooldownTtl = await this.redis.ttl(RedisKeys.otpCooldown(phone));
    if (cooldownTtl > 0) {
      throw new AppException('RATE_LIMITED', `Please wait ${cooldownTtl} s before requesting a new OTP`, {
        retry_after: cooldownTtl,
      });
    }

    const sendsKey = RedisKeys.otpSends(phone);
    const sends = await this.redis.incr(sendsKey);
    if (sends === 1) await this.redis.expire(sendsKey, OTP_SEND_WINDOW_S);
    if (sends > OTP_SEND_MAX_PER_WINDOW) {
      const ttl = await this.redis.ttl(sendsKey);
      throw new AppException('RATE_LIMITED', 'Too many OTP requests. Try again later.', {
        retry_after: ttl > 0 ? ttl : OTP_SEND_WINDOW_S,
      });
    }

    const expiresIn = await this.settings.get('otp_expiry_s');
    await this.redis.set(RedisKeys.otpCooldown(phone), '1', 'EX', OTP_RESEND_AFTER_S);

    if (deliver) {
      const otp = sixDigitOtp();
      const key = RedisKeys.otp(phone);
      await this.redis
        .multi()
        .del(key)
        .hset(key, { h: this.digest(phone, otp), a: '0' })
        .expire(key, expiresIn)
        .exec();
      await this.sms.sendOtp(phone, otp);
    }
    return { expires_in: expiresIn, resend_after: OTP_RESEND_AFTER_S };
  }

  /** Throws OTP_EXPIRED / OTP_INVALID / OTP_LOCKED; consumes the OTP on success. */
  async verify(phone: string, otp: string): Promise<void> {
    await this.assertNotLocked(phone);

    const key = RedisKeys.otp(phone);
    const stored = await this.redis.hget(key, 'h');
    if (!stored) throw new AppException('OTP_EXPIRED', 'OTP expired or not requested. Request a new one.');

    if (safeEqualHex(stored, this.digest(phone, otp))) {
      // Single use. If two verifies race, only the one that deletes the key wins.
      const deleted = await this.redis.del(key);
      if (deleted === 1) return;
      throw new AppException('OTP_EXPIRED', 'OTP already used. Request a new one.');
    }

    const maxAttempts = await this.settings.get('otp_max_attempts');
    const attempts = await this.redis.hincrby(key, 'a', 1);
    if (attempts >= maxAttempts) {
      await this.redis.multi().del(key).set(RedisKeys.otpLock(phone), '1', 'EX', OTP_LOCK_S).exec();
      throw new AppException('OTP_LOCKED', 'Too many wrong OTPs. Try again in 15 minutes.', {
        retry_after: OTP_LOCK_S,
      });
    }
    throw new AppException('OTP_INVALID', 'Wrong OTP', { attempts_left: maxAttempts - attempts });
  }

  private async assertNotLocked(phone: string): Promise<void> {
    const ttl = await this.redis.ttl(RedisKeys.otpLock(phone));
    if (ttl > 0) {
      throw new AppException('OTP_LOCKED', 'Too many wrong OTPs. Try again later.', { retry_after: ttl });
    }
  }

  private digest(phone: string, otp: string): string {
    return hmacHex(this.secret, `${phone}:${otp}`);
  }
}
