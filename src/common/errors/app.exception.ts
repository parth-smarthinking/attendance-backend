import { HttpException } from '@nestjs/common';
import { ErrorCode, ErrorCodes } from './error-codes';

/**
 * The one exception type services throw. Rendered by AllExceptionsFilter as
 * `{ "error": { "code", "message", "details" } }` (BRD 5.4).
 */
export class AppException extends HttpException {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    public readonly details?: Record<string, unknown>,
  ) {
    super({ code, message, details }, ErrorCodes[code]);
  }
}
