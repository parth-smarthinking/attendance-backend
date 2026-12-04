import { Logger } from '@nestjs/common';
import type { SmsProvider } from './sms.provider';

/**
 * MSG91 (India, DLT-registered template). BRD 11.5 leaves MSG91 vs Twilio open,
 * so this is wired but not finished: fill in once the DLT template is approved.
 * The OTP is generated and verified by this API; MSG91 only delivers it.
 */
export class Msg91SmsProvider implements SmsProvider {
  private readonly logger = new Logger('Msg91Sms');

  constructor(
    private readonly authKey: string,
    private readonly templateId: string,
  ) {}

  async sendOtp(phone: string, otp: string): Promise<void> {
    // TODO(open question 11.5): confirm template variables with the DLT template.
    const res = await fetch('https://control.msg91.com/api/v5/flow', {
      method: 'POST',
      headers: { authkey: this.authKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        template_id: this.templateId,
        recipients: [{ mobiles: phone.replace(/^\+/, ''), otp }],
      }),
    });
    if (!res.ok) {
      this.logger.error(`MSG91 send failed: HTTP ${res.status}`);
    }
  }
}
