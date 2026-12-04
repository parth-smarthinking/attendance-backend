import { Logger } from '@nestjs/common';
import type { SmsProvider } from './sms.provider';

/**
 * Development / test provider: writes the OTP to the log instead of sending
 * an SMS. Refused in production by env validation.
 */
export class ConsoleSmsProvider implements SmsProvider {
  private readonly logger = new Logger('ConsoleSms');
  /** Last OTP per phone, for e2e tests only. */
  readonly sent = new Map<string, string>();

  async sendOtp(phone: string, otp: string): Promise<void> {
    this.sent.set(phone, otp);
    this.logger.warn(`[DEV ONLY] OTP for ${phone}: ${otp}`);
  }
}
