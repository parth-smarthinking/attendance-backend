import { Logger } from '@nestjs/common';
import type { SmsProvider } from './sms.provider';

const RECENT_MAX = 50;

/**
 * Development / test provider: writes the OTP to the log instead of sending
 * an SMS. Refused in production by env validation.
 */
export class ConsoleSmsProvider implements SmsProvider {
  private readonly logger = new Logger('ConsoleSms');
  /** Last OTP per phone, for e2e tests only. */
  readonly sent = new Map<string, string>();
  /** Newest first, at most RECENT_MAX: read by the super-admin dev OTP page (GET /dev/otps). */
  readonly recent: { phone: string; otp: string; sentAt: Date }[] = [];

  async sendOtp(phone: string, otp: string): Promise<void> {
    this.sent.set(phone, otp);
    this.recent.unshift({ phone, otp, sentAt: new Date() });
    this.recent.length = Math.min(this.recent.length, RECENT_MAX);
    this.logger.warn(`[DEV ONLY] OTP for ${phone}: ${otp}`);
  }
}
