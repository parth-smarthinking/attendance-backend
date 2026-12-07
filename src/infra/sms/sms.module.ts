import { Global, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../config/env.validation';
import { ConsoleSmsProvider } from './console-sms.provider';
import { Msg91SmsProvider } from './msg91-sms.provider';
import { SMS_PROVIDER, type SmsProvider } from './sms.provider';

@Global()
@Module({
  providers: [
    {
      provide: SMS_PROVIDER,
      inject: [ConfigService],
      useFactory: (config: ConfigService<Env, true>): SmsProvider => {
        switch (config.get('SMS_PROVIDER', { infer: true })) {
          case 'msg91':
            return new Msg91SmsProvider(
              config.get('MSG91_AUTH_KEY', { infer: true }) ?? '',
              config.get('MSG91_OTP_TEMPLATE_ID', { infer: true }) ?? '',
              config.get('MSG91_OTP_VARIABLE', { infer: true }),
            );
          case 'twilio':
            throw new Error('Twilio SMS provider is not implemented yet (BRD open question 11.5)');
          default:
            return new ConsoleSmsProvider();
        }
      },
    },
  ],
  exports: [SMS_PROVIDER],
})
export class SmsModule {}
