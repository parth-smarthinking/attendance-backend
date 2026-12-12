import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { AttendanceCoreModule } from '../attendance/core/attendance-core.module';
import { CreateTravelDto, TravelDecisionDto, TravelQuery } from './travel.dto';
import { TravelService } from './travel.service';

@ApiTags('travel')
@ApiBearerAuth()
@Controller()
export class TravelController {
  constructor(private readonly travel: TravelService) {}

  // ---- employee (mobile) ----
  @Get('me/travel-requests')
  own(@Query() q: TravelQuery, @CurrentUser() actor: AuthUser) { return this.travel.list(actor, q, true); }

  @Get('me/travel/sites')
  async sites(@CurrentUser() actor: AuthUser) { return { data: await this.travel.sitesToVisit(actor) }; }

  @Get('me/travel/today')
  async today(@CurrentUser() actor: AuthUser) { return { data: await this.travel.today(actor) }; }

  @Post('me/travel-requests')
  async create(@Body() dto: CreateTravelDto, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.travel.create(dto, actor, meta) };
  }

  @Post('me/travel-requests/:id/cancel') @HttpCode(200)
  async cancel(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.travel.decide(id, 'CANCELLED', undefined, actor, meta) };
  }

  // ---- admins (web) ----
  @Roles(...WEB_ROLES_ALL) @Get('travel-requests')
  list(@Query() q: TravelQuery, @CurrentUser() actor: AuthUser) { return this.travel.list(actor, q, false); }

  @Roles(...WEB_ROLES_ALL) @Get('travel-requests/:id')
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: AuthUser) { return { data: await this.travel.get(actor, id, false) }; }

  @Roles(...WEB_ROLES_ALL) @Post('travel-requests/:id/approve') @HttpCode(200)
  async approve(@Param('id', ParseUUIDPipe) id: string, @Body() dto: TravelDecisionDto, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.travel.decide(id, 'APPROVED', dto.remark, actor, meta) };
  }

  @Roles(...WEB_ROLES_ALL) @Post('travel-requests/:id/reject') @HttpCode(200)
  async reject(@Param('id', ParseUUIDPipe) id: string, @Body() dto: TravelDecisionDto, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.travel.decide(id, 'REJECTED', dto.remark, actor, meta) };
  }
}

@Module({ imports: [AttendanceCoreModule], controllers: [TravelController], providers: [TravelService], exports: [TravelService] })
export class TravelModule {}
