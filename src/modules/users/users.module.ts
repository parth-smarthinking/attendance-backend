import { Module } from '@nestjs/common';
import { UsersController } from './users.controller';
import { UsersImportService } from './users-import.service';
import { UsersService } from './users.service';

@Module({
  controllers: [UsersController],
  providers: [UsersService, UsersImportService],
  exports: [UsersService, UsersImportService],
})
export class UsersModule {}
