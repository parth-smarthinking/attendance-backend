import { Controller, Get, Module, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import { AnalyticsQuery } from './analytics.dto';
import { AnalyticsService } from './analytics.service';

@ApiTags('analytics')
@ApiBearerAuth()
@Controller('analytics')
export class AnalyticsController {
  constructor(private readonly svc: AnalyticsService) {}

  /** ANL-01: Admin sees everyone, a Manager their team. */
  @Roles(...WEB_ROLES_ALL) @Get('overview')
  overview(@CurrentUser() u: AuthUser, @Query() q: AnalyticsQuery) { return this.svc.overview(u, q); }
}

/** [P3] ANL-01 analytics (read only). */
@Module({ controllers: [AnalyticsController], providers: [AnalyticsService] })
export class AnalyticsModule {}
