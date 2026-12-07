import { Module } from '@nestjs/common';
import { AttendanceCoreModule } from '../attendance/core/attendance-core.module';
import { LeaveController } from './leave.controller';
import { LeaveService } from './leave.service';

@Module({ imports: [AttendanceCoreModule], controllers: [LeaveController], providers: [LeaveService], exports: [LeaveService] })
export class LeaveModule {}
