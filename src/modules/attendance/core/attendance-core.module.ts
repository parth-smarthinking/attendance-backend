import { Module } from '@nestjs/common';
import { ShiftsModule } from '../../shifts/shifts.module';
import { AttendanceDayService } from './attendance-day.service';
import { AttendanceJobsService } from './attendance-jobs.service';

/** Day + status logic and the job bodies; shared by the API and the worker (no HTTP here). */
@Module({
  imports: [ShiftsModule],
  providers: [AttendanceDayService, AttendanceJobsService],
  exports: [AttendanceDayService, AttendanceJobsService, ShiftsModule],
})
export class AttendanceCoreModule {}
