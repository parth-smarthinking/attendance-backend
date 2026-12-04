import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import { AppException } from '../errors/app.exception';
import { ErrorCode } from '../errors/error-codes';

interface ErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

const STATUS_TO_CODE: Partial<Record<number, ErrorCode>> = {
  [HttpStatus.BAD_REQUEST]: 'VALIDATION_ERROR',
  [HttpStatus.UNAUTHORIZED]: 'UNAUTHORIZED',
  [HttpStatus.FORBIDDEN]: 'FORBIDDEN',
  [HttpStatus.NOT_FOUND]: 'NOT_FOUND',
  [HttpStatus.CONFLICT]: 'CONFLICT',
  [HttpStatus.PAYLOAD_TOO_LARGE]: 'VALIDATION_ERROR',
  [HttpStatus.TOO_MANY_REQUESTS]: 'RATE_LIMITED',
};

/** Renders every error in the BRD 5.4 envelope and never leaks stack traces. */
@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('Exceptions');

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp();
    const res = ctx.getResponse<Response>();
    const req = ctx.getRequest<Request>();

    const [status, body] = this.toBody(exception);
    if (status >= 500) {
      this.logger.error(
        { err: exception, requestId: req.headers['x-request-id'], path: req.url },
        'Unhandled error',
      );
    }
    res.status(status).json(body);
  }

  private toBody(exception: unknown): [number, ErrorBody] {
    if (exception instanceof AppException) {
      const r = exception.getResponse() as ErrorBody['error'];
      return [exception.getStatus(), { error: r }];
    }
    if (exception instanceof ThrottlerException) {
      return [429, { error: { code: 'RATE_LIMITED', message: 'Too many requests, slow down' } }];
    }
    if (exception instanceof HttpException) {
      const status = exception.getStatus();
      const code = STATUS_TO_CODE[status] ?? (status >= 500 ? 'INTERNAL_ERROR' : 'VALIDATION_ERROR');
      const raw = exception.getResponse();
      // class-validator: { message: string[] } -> details.fields
      if (status === 400 && typeof raw === 'object' && raw && Array.isArray((raw as any).message)) {
        return [
          status,
          {
            error: {
              code: 'VALIDATION_ERROR',
              message: 'Some fields are missing or invalid',
              details: { fields: (raw as any).message },
            },
          },
        ];
      }
      const message =
        typeof raw === 'string' ? raw : ((raw as any)?.message as string) ?? exception.message;
      return [status, { error: { code, message } }];
    }
    return [
      HttpStatus.INTERNAL_SERVER_ERROR,
      { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Quote the X-Request-Id.' } },
    ];
  }
}
