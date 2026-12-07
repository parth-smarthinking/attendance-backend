import { AlertsModule } from '../alerts/alerts.module';
import { Module } from '@nestjs/common';
import { DeviceRegistrationService } from './device-registration.service';
import { DevicesController } from './devices.controller';
import { DevicesService } from './devices.service';

/** DEV-01..08: registration on login + the admin approvals queue (/devices). */
@Module({
  imports: [AlertsModule],
  controllers: [DevicesController],
  providers: [DeviceRegistrationService, DevicesService],
  exports: [DeviceRegistrationService],
})
export class DevicesModule {}
