import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex');

export const hmacHex = (secret: string, value: string): string =>
  createHmac('sha256', secret).update(value).digest('hex');

/** Constant-time comparison of two hex strings. */
export function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/** 256-bit url-safe opaque token (refresh tokens, MFA challenge ids). */
export const opaqueToken = (): string => randomBytes(32).toString('base64url');

/** Uniform 6-digit OTP from a CSPRNG. */
export const sixDigitOtp = (): string => randomInt(0, 1_000_000).toString().padStart(6, '0');
