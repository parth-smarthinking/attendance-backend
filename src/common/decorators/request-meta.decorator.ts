import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { requestMeta, type RequestMeta } from '../utils/request';

/** Injects client metadata (ip, user agent, request id, device uid, app version). */
export const Meta = createParamDecorator(
  (_d: unknown, ctx: ExecutionContext): RequestMeta => requestMeta(ctx.switchToHttp().getRequest()),
);
