import { Module } from '@nestjs/common';
import { AttendanceCoreModule } from '../attendance/core/attendance-core.module';
import { PhaseTwoReportsService } from './phase-two-reports.service';
import { ReportExportService } from './report-export.service';
import { ReportsService } from './reports.service';

/** Report building and export, without HTTP: shared by the API (requests) and the worker (report-export job). */
@Module({
  imports: [AttendanceCoreModule],
  providers: [PhaseTwoReportsService, ReportsService, ReportExportService],
  exports: [ReportsService, ReportExportService],
})
export class ReportsCoreModule {}
