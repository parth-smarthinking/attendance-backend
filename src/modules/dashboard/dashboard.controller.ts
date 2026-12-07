import { Controller, Get, Query } from '@nestjs/common';
import { exportList } from '../../common/utils/list-export';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import { DashboardService, TodayQuery } from './dashboard.service';

/** BRD 7.6 GET /dashboard/today (Admin, Manager for their team). Response: `{ data: rows, meta, counts, date }`. */
@ApiTags('dashboard')
@ApiBearerAuth()
@Roles(...WEB_ROLES_ALL)
@Controller('dashboard')
export class DashboardController {
  constructor(private readonly svc: DashboardService) {}

  @Get('today')
  today(@CurrentUser() u: AuthUser, @Query() q: TodayQuery) { return this.svc.today(u, q); }
  @Get('today/export')
  export(@CurrentUser() u: AuthUser, @Query() q: TodayQuery) {
    return exportList('Today dashboard', [
      ['user.employee_code', 'Employee code'], ['user.full_name', 'Employee'], ['department.name', 'Department'],
      ['shift.name', 'Shift'], ['check_in_at', 'Check-in'], ['check_in_site.name', 'Check-in site'],
      ['check_out_at', 'Check-out'], ['worked_minutes', 'Worked minutes'], ['status', 'Status'],
      ['late_minutes', 'Late by'],
    ], (page) => this.svc.today(u, { ...q, ...page }));
  }

}
