import { Module } from '@nestjs/common';
import { DeviceRegistrationService } from './device-registration.service';

/** Phase 1 device binding. Admin endpoints (/devices ...) come with API generation. */
@Module({
  providers: [DeviceRegistrationService],
  exports: [DeviceRegistrationService],
})
export class DevicesModule {}
