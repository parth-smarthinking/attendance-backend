import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { AppException } from '../errors/app.exception';
import { PrismaService } from '../../infra/prisma/prisma.service';
import type { AuthUser } from '../types/auth-user';

/**
 * DEV-04 / DEV-07 / DEV-08: the request's X-Device-Id must be the user's one
 * APPROVED device and that device must not be rooted / an emulator.
 * Runs after JwtAuthGuard. The punch module records a blocked attempt when
 * this fails (BRD 5.1 steps 2-3); this guard only decides.
 */
@Injectable()
export class ApprovedDeviceGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request & { user: AuthUser }>();
    const deviceUid = req.headers['x-device-id'];
    if (typeof deviceUid !== 'string' || !deviceUid) {
      throw new AppException('DEVICE_NOT_APPROVED', 'X-Device-Id header is required');
    }
    const device = await this.prisma.device.findUnique({
      where: { userId_deviceUid: { userId: req.user.id, deviceUid } },
      select: { status: true, isRooted: true, isEmulator: true },
    });
    if (!device || device.status !== 'APPROVED') {
      throw new AppException('DEVICE_NOT_APPROVED', 'This phone is not approved for attendance yet', {
        device_status: device?.status ?? null,
      });
    }
    if (device.isRooted || device.isEmulator) {
      throw new AppException('DEVICE_COMPROMISED', 'Rooted phones and emulators cannot mark attendance');
    }
    return true;
  }
}
