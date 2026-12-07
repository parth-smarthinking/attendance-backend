import { ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';

const RATE_GROUP = Symbol('rate-group');
export const RateGroup = (name: string) => SetMetadata(RATE_GROUP, name);

/**
 * Rate limits per authenticated user (BRD 7.1: punches 10/min per user, others 120/min per user),
 * falling back to the client IP for public routes (OTP: 5/min per IP).
 * Registered after JwtAuthGuard so `req.user` is already set.
 */
@Injectable()
export class UserThrottlerGuard extends ThrottlerGuard {
  protected override generateKey(context: ExecutionContext, tracker: string, name: string): string {
    const group = this.reflector.get<string>(RATE_GROUP, context.getHandler()) ?? 'general';
    return `${name}:${group}:${tracker}`;
  }

  protected override async getTracker(req: Record<string, any>): Promise<string> {
    return req.user?.id ?? req.ip;
  }
}
