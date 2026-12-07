import { AlertsModule } from '../alerts/alerts.module';
import { Body, Controller, Get, HttpCode, Module, Post, Query } from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import { AttendanceCoreModule } from '../attendance/core/attendance-core.module';
import { SitesModule } from '../sites/sites.module';
import { TrackingService } from './tracking.service';
import { LiveMapQuery, PingsDto } from './tracking.dto';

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
}
@Module({ imports: [AlertsModule, AttendanceCoreModule, SitesModule], controllers: [TrackingController], providers: [TrackingService] })
export class TrackingModule {}
