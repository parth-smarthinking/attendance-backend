import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { IsEnum, IsISO8601, IsOptional, IsString, IsUUID, Length, Matches } from 'class-validator';
import { RegType, RequestStatus } from '../../generated/prisma/client';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import { DateRangeQuery } from '../../common/dto/date-range.dto';
import { YMD } from '../../common/dto/query';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { AttendanceCoreModule } from '../attendance/core/attendance-core.module';
import { DecisionDto } from '../leave/leave.dto';
import { RegularizationService } from './regularization.service';

export class RegularizationInput {
  @Matches(YMD) attendance_date!: string;
  @IsEnum(RegType) reg_type!: RegType;
  @IsOptional() @IsISO8601({ strict: true, strictSeparator: true }) requested_check_in?: string;
  @IsOptional() @IsISO8601({ strict: true, strictSeparator: true }) requested_check_out?: string;
  @IsUUID() site_id!: string;
  @IsString() @Length(1, 2000) reason!: string;
}
export class RegularizationQuery extends DateRangeQuery {
  @IsOptional() @IsEnum(RequestStatus) status?: RequestStatus;
  @IsOptional() @IsUUID() user_id?: string;
}

@Controller()
class RegularizationController {
  constructor(private readonly service: RegularizationService) {}

  @Get('me/regularizations')
  own(@Query() q: RegularizationQuery, @CurrentUser() actor: AuthUser) { return this.service.list(q, actor, true); }

  @Post('me/regularizations')
  async create(@Body() dto: RegularizationInput, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.service.create(dto, actor, meta) };
  }

  @Roles(...WEB_ROLES_ALL) @Get('regularizations')
  list(@Query() q: RegularizationQuery, @CurrentUser() actor: AuthUser) { return this.service.list(q, actor, false); }

  @Roles(...WEB_ROLES_ALL) @Post('regularizations/:id/approve') @HttpCode(200)
  async approve(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.service.decide(id, 'APPROVED', dto.remark, actor, meta) };
  }

  @Roles(...WEB_ROLES_ALL) @Post('regularizations/:id/reject') @HttpCode(200)
  async reject(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.service.decide(id, 'REJECTED', dto.remark, actor, meta) };
  }
}

@Module({ imports: [AttendanceCoreModule], controllers: [RegularizationController], providers: [RegularizationService] })
export class RegularizationModule {}
