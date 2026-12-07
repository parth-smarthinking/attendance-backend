import { Logger } from '@nestjs/common';
import type { SmsProvider } from './sms.provider';

/** Attendance generates and verifies the OTP. MSG91 delivers it via the configured DLT template. */
export class Msg91SmsProvider implements SmsProvider {
  private readonly logger = new Logger('Msg91Sms');

  constructor(
    private readonly authKey: string,
    private readonly templateId: string,
    private readonly otpVariable: string,
  ) {}

  async sendOtp(phone: string, otp: string): Promise<void> {
    try {
      const response = await fetch('https://control.msg91.com/api/v5/flow', {
        method: 'POST',
        headers: { accept: 'application/json', authkey: this.authKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          template_id: this.templateId,
          recipients: [{ mobiles: phone.replace(/^\+/, ''), [this.otpVariable]: otp }],
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok || (await response.json() as { type?: string }).type !== 'success') {
        this.logger.error({ status: response.status }, 'MSG91 rejected an OTP delivery request');
      }
    } catch (err) {
      this.logger.error({ errorType: err instanceof Error ? err.name : 'Unknown' }, 'MSG91 OTP delivery request failed');
    }
  }
}
