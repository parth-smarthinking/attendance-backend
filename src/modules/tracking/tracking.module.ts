import { AlertsModule } from '../alerts/alerts.module';
import { Body, Controller, Get, HttpCode, Module, Post, Query } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import { AttendanceCoreModule } from '../attendance/core/attendance-core.module';
import { SitesModule } from '../sites/sites.module';
import { TravelModule } from '../travel/travel.module';
import { TrackingService } from './tracking.service';
import { LiveMapQuery, PingsDto, RouteQuery } from './tracking.dto';

@Controller()
class TrackingController {
  constructor(private readonly tracking: TrackingService) {}

  @Post('me/pings') @HttpCode(200)
  async ingest(@Body() dto: PingsDto, @CurrentUser() actor: AuthUser) {
    return { data: await this.tracking.ingest(dto, actor) };
  }

  @Roles(...WEB_ROLES_ALL) @Get('live-map')
  async live(@Query() q: LiveMapQuery, @CurrentUser() actor: AuthUser) {
    return { data: await this.tracking.live(q, actor) };
  }

  @Roles(...WEB_ROLES_ALL) @Get('live-map/route')
  async route(@Query() q: RouteQuery, @CurrentUser() actor: AuthUser) {
    return { data: await this.tracking.route(q, actor) };
  }
}
@Module({ imports: [AlertsModule, AttendanceCoreModule, SitesModule, TravelModule], controllers: [TrackingController], providers: [TrackingService], exports: [TrackingService] })
export class TrackingModule {}
