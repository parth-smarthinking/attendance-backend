import { HttpStatus } from '@nestjs/common';

/**
 * Every error code the API can return (BRD 5.4), with its HTTP status.
 * Clients switch on `code`, never on `message`.
 */
export const ErrorCodes = {
  VALIDATION_ERROR: HttpStatus.BAD_REQUEST,
  UNAUTHORIZED: HttpStatus.UNAUTHORIZED,
  OTP_INVALID: HttpStatus.UNAUTHORIZED,
  OTP_EXPIRED: HttpStatus.UNAUTHORIZED,
  INVALID_CREDENTIALS: HttpStatus.UNAUTHORIZED, // not in BRD: web login failure
  MFA_REQUIRED: HttpStatus.UNAUTHORIZED, // not in BRD: password ok, OTP step pending
  FORBIDDEN: HttpStatus.FORBIDDEN,
  USER_INACTIVE: HttpStatus.FORBIDDEN,
  NOT_FOUND: HttpStatus.NOT_FOUND,
  APP_UPDATE_REQUIRED: 426 as HttpStatus, // Upgrade Required
  CONFLICT: HttpStatus.CONFLICT,

  DEVICE_NOT_APPROVED: HttpStatus.UNPROCESSABLE_ENTITY,
  DEVICE_COMPROMISED: HttpStatus.UNPROCESSABLE_ENTITY,
  MOCK_LOCATION: HttpStatus.UNPROCESSABLE_ENTITY,
  STALE_LOCATION: HttpStatus.UNPROCESSABLE_ENTITY,
  LOW_ACCURACY: HttpStatus.UNPROCESSABLE_ENTITY,
  OUTSIDE_GEOFENCE: HttpStatus.UNPROCESSABLE_ENTITY,
  OUTSIDE_SHIFT_WINDOW: HttpStatus.UNPROCESSABLE_ENTITY,
  ALREADY_CHECKED_IN: HttpStatus.UNPROCESSABLE_ENTITY,
  NOT_CHECKED_IN: HttpStatus.UNPROCESSABLE_ENTITY,
  SELFIE_REQUIRED: HttpStatus.UNPROCESSABLE_ENTITY,
  SELFIE_INVALID: HttpStatus.UNPROCESSABLE_ENTITY,
  OFFLINE_TOO_OLD: HttpStatus.UNPROCESSABLE_ENTITY, // [P2]
  FACE_MISMATCH: HttpStatus.UNPROCESSABLE_ENTITY, // [P3]
  LIVENESS_FAILED: HttpStatus.UNPROCESSABLE_ENTITY, // [P3]

  RATE_LIMITED: HttpStatus.TOO_MANY_REQUESTS,
  OTP_LOCKED: HttpStatus.TOO_MANY_REQUESTS,
  INTERNAL_ERROR: HttpStatus.INTERNAL_SERVER_ERROR,
  SERVICE_UNAVAILABLE: HttpStatus.SERVICE_UNAVAILABLE, // [P3] face service not configured or not answering
} as const satisfies Record<string, number>;

export type ErrorCode = keyof typeof ErrorCodes;
