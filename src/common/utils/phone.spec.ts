import { describe, expect, it } from 'vitest';
import { toE164 } from './phone';
import { sixDigitOtp, safeEqualHex, sha256Hex } from './crypto';

describe('toE164', () => {
  it.each([
    ['9876543210', '+919876543210'],
    ['+91 98765 43210', '+919876543210'],
    ['+919876543210', '+919876543210'],
  ])('%s -> %s', (input, expected) => expect(toE164(input)).toBe(expected));

  it('rejects junk', () => {
    expect(toE164('12345')).toBeNull();
    expect(toE164('abc')).toBeNull();
  });
});

describe('crypto helpers', () => {
  it('OTP is always 6 digits', () => {
    for (let i = 0; i < 200; i++) expect(sixDigitOtp()).toMatch(/^\d{6}$/);
  });
  it('safeEqualHex', () => {
    expect(safeEqualHex(sha256Hex('a'), sha256Hex('a'))).toBe(true);
    expect(safeEqualHex(sha256Hex('a'), sha256Hex('b'))).toBe(false);
    expect(safeEqualHex('ab', 'abcd')).toBe(false);
  });
});
