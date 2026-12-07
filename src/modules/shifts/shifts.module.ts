import { Module } from '@nestjs/common';
import { ShiftResolver } from './shift-resolver.service';
import { ShiftsController } from './shifts.controller';
import { ShiftsService } from './shifts.service';

@Module({
  controllers: [ShiftsController],
  providers: [ShiftsService, ShiftResolver],
  exports: [ShiftResolver],
})
export class ShiftsModule {}
