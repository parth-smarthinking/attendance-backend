/** Fixed auth limits from the BRD that are not admin settings. */
export const OTP_LOCK_S = 15 * 60; // AUTH-02: 15-minute lock after max wrong tries
export const OTP_SEND_WINDOW_S = 15 * 60; // AUTH-03: window for the send cap
export const OTP_SEND_MAX_PER_WINDOW = 3; // AUTH-03
export const OTP_RESEND_AFTER_S = 60; // AUTH-03: resend timer

/** Not in BRD: brute-force guard on web password login (see docs/auth.md). */
export const PASSWORD_MAX_FAILS = 5;
export const PASSWORD_LOCK_S = 15 * 60;

/** Not in BRD: lifetime of the "password ok, now enter OTP" challenge. */
export const MFA_CHALLENGE_TTL_S = 5 * 60;

export const WEB_ROLES = ['SUPER_ADMIN', 'ADMIN', 'MANAGER'] as const;

export const RedisKeys = {
  otp: (phone: string) => `otp:${phone}`, // BRD 6.4: hash + attempts, TTL otp_expiry_s
  otpLock: (phone: string) => `otp:lock:${phone}`,
  otpCooldown: (phone: string) => `otp:cooldown:${phone}`,
  otpSends: (phone: string) => `otp:sends:${phone}`,
  passwordFails: (email: string) => `login:fails:${email}`,
  mfaChallenge: (id: string) => `mfa:${id}`,
};
