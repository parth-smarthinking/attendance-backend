import { parsePhoneNumberFromString } from 'libphonenumber-js';

/**
 * Normalise to E.164. Ten-digit numbers without a country code are treated as
 * Indian (+91), matching the "+91 prefix" on the login screen (BRD M2).
 * Returns null when the number is not valid.
 */
export function toE164(input: string, defaultCountry: 'IN' = 'IN'): string | null {
  const parsed = parsePhoneNumberFromString(input.trim(), defaultCountry);
  return parsed && parsed.isValid() ? parsed.number : null;
}
