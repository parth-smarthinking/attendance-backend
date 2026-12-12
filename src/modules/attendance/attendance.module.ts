import { TravelModule } from '../travel/travel.module';
import { AlertsModule } from '../alerts/alerts.module';
import { FaceModule } from '../face/face.module';
import { Module } from '@nestjs/common';
import { ShiftsModule } from '../shifts/shifts.module';
import { SitesModule } from '../sites/sites.module';
import { UsersModule } from '../users/users.module';
import { AttendanceAdminController, AttendanceController } from './attendance.controller';
import { AttendanceAdminService } from './attendance-admin.service';
import { AttendanceCoreModule } from './core/attendance-core.module';
import { MeService } from './me.service';
import { PunchService } from './punch.service';

/** The core of the product: punches (BRD 5.1), history and the admin views of attendance. */
@Module({
  imports: [AlertsModule, AttendanceCoreModule, FaceModule, ShiftsModule, SitesModule, TravelModule, UsersModule],
  controllers: [AttendanceController, AttendanceAdminController],
  providers: [PunchService, MeService, AttendanceAdminService],
  exports: [AttendanceAdminService, AttendanceCoreModule],
})
export class AttendanceModule {}
