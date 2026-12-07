import { Module } from '@nestjs/common';
import { ReportsController } from './reports.controller';
import { ReportsCoreModule } from './reports-core.module';

@Module({ imports: [ReportsCoreModule], controllers: [ReportsController] })
export class ReportsModule {}
