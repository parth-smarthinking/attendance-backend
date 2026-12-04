export const SMS_PROVIDER = Symbol('SMS_PROVIDER');

export interface SmsProvider {
  /** Send a login OTP. Must not throw for "number unreachable"; log instead. */
  sendOtp(phoneE164: string, otp: string): Promise<void>;
}
