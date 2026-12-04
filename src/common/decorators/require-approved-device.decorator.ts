import { applyDecorators, SetMetadata, UseGuards } from '@nestjs/common';
import { ApprovedDeviceGuard } from '../guards/approved-device.guard';

export const REQUIRE_APPROVED_DEVICE = 'requireApprovedDevice';
/**
 * DEV-04 / DEV-07: the request must come from the caller's APPROVED device
 * (X-Device-Id header). Use on punch endpoints.
 */
export const RequireApprovedDevice = () =>
  applyDecorators(SetMetadata(REQUIRE_APPROVED_DEVICE, true), UseGuards(ApprovedDeviceGuard));
