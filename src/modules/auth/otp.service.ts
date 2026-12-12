import { Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type Redis from 'ioredis';
import { PushService } from '../../infra/push/push.service';
import { REDIS } from '../../infra/redis/redis.module';
import { SMS_PROVIDER, type SmsProvider } from '../../infra/sms/sms.provider';
import { AppException } from '../../common/errors/app.exception';
import { hmacHex, sixDigitOtp } from '../../common/utils/crypto';
import type { Env } from '../../config/env.validation';
import { SettingsService } from '../settings/settings.service';
import {
  OTP_LOCK_S,
  OTP_RESEND_AFTER_S,
  OTP_SEND_MAX_PER_WINDOW,
  OTP_SEND_WINDOW_S,
  RedisKeys,
} from './auth.constants';

const RESERVE_OTP = `
  local locked = redis.call('TTL', KEYS[1])
  if locked >= 0 then return {'LOCKED', locked} end
  local cooldown = redis.call('TTL', KEYS[2])
  if cooldown >= 0 then return {'COOLDOWN', cooldown} end
  local sends = tonumber(redis.call('GET', KEYS[3]) or '0')
  if sends >= tonumber(ARGV[1]) then return {'SEND_LIMIT', redis.call('TTL', KEYS[3])} end
  if redis.call('INCR', KEYS[3]) == 1 then redis.call('EXPIRE', KEYS[3], ARGV[2]) end
  redis.call('SET', KEYS[2], '1', 'EX', ARGV[3])
  if ARGV[4] ~= '' then
    redis.call('DEL', KEYS[4])
    redis.call('HSET', KEYS[4], 'h', ARGV[4], 'a', '0')
    redis.call('EXPIRE', KEYS[4], ARGV[5])
  end
  return {'OK', 0}
`;

const VERIFY_OTP = `
  local locked = redis.call('TTL', KEYS[1])
  if locked >= 0 then return {'LOCKED', locked} end
  local stored = redis.call('HGET', KEYS[2], 'h')
  if not stored then return {'EXPIRED', 0} end

  local difference = 0
  for i = 1, #stored do
    difference = bit.bor(difference, bit.bxor(string.byte(stored, i), string.byte(ARGV[1], i)))
  end
  if difference == 0 then
    redis.call('DEL', KEYS[2])
    return {'OK', 0}
  end
  local attempts = redis.call('HINCRBY', KEYS[2], 'a', 1)
  local maxAttempts = tonumber(ARGV[2])
  if attempts >= maxAttempts then
    redis.call('DEL', KEYS[2])
    redis.call('SET', KEYS[1], '1', 'EX', ARGV[3])
    return {'LOCKED', tonumber(ARGV[3])}
  end
  return {'WRONG', maxAttempts - attempts}
`;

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
    private readonly push: PushService,
    config: ConfigService<Env, true>,
  ) {
    this.secret = config.get('OTP_HMAC_SECRET', { infer: true });
    // Test builds only: SMS_PROVIDER=console is refused in production (env validation), so this is never on there.
    this.pushOtp = config.get('SMS_PROVIDER', { infer: true }) === 'console' && config.get('NODE_ENV', { infer: true }) !== 'production';
  }

  private readonly logger = new Logger(OtpService.name);
  private readonly pushOtp: boolean;

  /**
   * Applies the send limits, then sends only if `deliver` is true. Callers pass
   * deliver=false for unknown / inactive numbers so the response is identical
   * and the number's existence is not revealed (AUTH-04).
   */
  async send(phone: string, deliver: boolean, pushToken?: string): Promise<{ expires_in: number; resend_after: number }> {
    const expiresIn = await this.settings.get('otp_expiry_s');
    const otp = deliver ? sixDigitOtp() : null;
    const [state, ttl] = await this.redis.eval(
      RESERVE_OTP, 4,
      RedisKeys.otpLock(phone), RedisKeys.otpCooldown(phone), RedisKeys.otpSends(phone), RedisKeys.otp(phone),
      OTP_SEND_MAX_PER_WINDOW, OTP_SEND_WINDOW_S, OTP_RESEND_AFTER_S, otp ? this.digest(phone, otp) : '', expiresIn,
    ) as [string, number];
    const retry = Math.max(1, ttl);
    if (state === 'LOCKED') throw new AppException('OTP_LOCKED', 'Too many wrong OTPs. Try again later.', { retry_after: retry });
    if (state === 'COOLDOWN') throw new AppException('RATE_LIMITED', `Please wait ${retry} s before requesting a new OTP`, { retry_after: retry });
    if (state === 'SEND_LIMIT') throw new AppException('RATE_LIMITED', 'Too many OTP requests. Try again later.', { retry_after: ttl >= 0 ? retry : OTP_SEND_WINDOW_S });
    if (otp) await this.sms.sendOtp(phone, otp);
    if (otp && pushToken && this.pushOtp) this.pushToPhone(pushToken, otp, expiresIn);
    return { expires_in: expiresIn, resend_after: OTP_RESEND_AFTER_S };
  }

  /**
   * TEST ONLY (no SMS service): the code is pushed to the phone that asked for it, so testers get it without an
   * admin reading it out. Not safe for real use: whoever types a number gets its code. Never runs in production.
   */
  private pushToPhone(token: string, otp: string, expiresIn: number) {
    const minutes = Math.max(1, Math.round(expiresIn / 60));
    void this.push.send([{
      to: token, title: 'Your sign-in code',
      body: `${otp} is your WorkTrack sign-in code. It expires in ${minutes} min. (Test build)`,
      data: { type: 'SIGN_IN_OTP', otp },
    }]).catch((err) => this.logger.warn({ err }, 'OTP push failed'));
  }

  /** Atomically verifies and consumes the OTP, or increments the number's wrong-attempt counter. */
  async verify(phone: string, otp: string): Promise<void> {
    const maxAttempts = await this.settings.get('otp_max_attempts');
    const [state, value] = await this.redis.eval(
      VERIFY_OTP, 2, RedisKeys.otpLock(phone), RedisKeys.otp(phone), this.digest(phone, otp), maxAttempts, OTP_LOCK_S,
    ) as [string, number];
    if (state === 'LOCKED') throw new AppException('OTP_LOCKED', 'Too many wrong OTPs. Try again in 15 minutes.', { retry_after: Math.max(1, value) });
    if (state === 'EXPIRED') throw new AppException('OTP_EXPIRED', 'OTP expired or not requested. Request a new one.');
    if (state === 'WRONG') throw new AppException('OTP_INVALID', 'Wrong OTP', { attempts_left: value });
  }

  private digest(phone: string, otp: string): string {
    return hmacHex(this.secret, `${phone}:${otp}`);
  }
}
