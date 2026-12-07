import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsEnum, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { AlertStatus, AlertType } from '../../generated/prisma/client';
import { Meta } from '../../common/decorators/request-meta.decorator';
import type { RequestMeta } from '../../common/utils/request';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import { DateRangeQuery } from '../../common/dto/date-range.dto';
import { PageQueryDto } from '../../common/dto/pagination.dto';
import type { AuthUser } from '../../common/types/auth-user';
import { AlertService } from './alert.service';

export class AlertQuery extends DateRangeQuery {
  @IsOptional() @IsEnum(AlertStatus) status?: AlertStatus;
  @IsOptional() @IsEnum(AlertType) alert_type?: AlertType;
  @IsOptional() @IsUUID() user_id?: string;
}
class RemarkDto {
  @Transform(({ value }) => typeof value === 'string' ? value.trim() : value)
  @IsString() @IsNotEmpty() @MaxLength(255) remark!: string;
}
@Controller('alerts') @Roles(...WEB_ROLES_ALL)
class AlertsController {
  constructor(private readonly alerts: AlertService) {}

  @Get()
  list(@CurrentUser() actor: AuthUser, @Query() q: AlertQuery) { return this.alerts.list(q, actor); }

  @Post(':id/acknowledge') @HttpCode(200)
  async acknowledge(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: AuthUser, @Body() dto: RemarkDto, @Meta() meta: RequestMeta) {
    return { data: await this.alerts.decide(id, actor, 'ACKNOWLEDGED', dto.remark, meta) };
  }

  @Post(':id/close') @HttpCode(200)
  async close(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: AuthUser, @Body() dto: RemarkDto, @Meta() meta: RequestMeta) {
    return { data: await this.alerts.decide(id, actor, 'CLOSED', dto.remark, meta) };
  }
}

@Controller('me/notifications')
class InboxController {
  constructor(private readonly alerts: AlertService) {}

  @Get()
  list(@CurrentUser() actor: AuthUser, @Query() q: PageQueryDto) { return this.alerts.inbox(actor, q); }

  @Post(':id/read') @HttpCode(200)
  async read(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: AuthUser) {
    return { data: await this.alerts.read(id, actor) };
  }
}

@Module({ controllers: [AlertsController, InboxController], providers: [AlertService], exports: [AlertService] })
export class AlertsModule {}
