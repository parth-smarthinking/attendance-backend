import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { exportList } from '../../common/utils/list-export';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { ADMIN_ROLES, Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { CreateShiftDto, ListShiftsQuery, UpdateShiftDto } from './dto/shift.dto';
import { ShiftsService } from './shifts.service';

/** BRD 7.5 shifts. Read: all web roles; write: Admin. */
@ApiTags('shifts')
@ApiBearerAuth()
@Controller('shifts')
export class ShiftsController {
  constructor(private readonly svc: ShiftsService) {}

  @Roles(...WEB_ROLES_ALL) @Get()
  list(@Query() q: ListShiftsQuery, @CurrentUser() u: AuthUser) { return this.svc.list(q, u); }

  @Roles(...WEB_ROLES_ALL) @Get('export')
  export(@Query() q: ListShiftsQuery, @CurrentUser() u: AuthUser) {
    return exportList('Shifts', [
      ['name', 'Name'], ['start_time', 'Start'], ['end_time', 'End'],
      ['is_night_shift', 'Night shift'], ['grace_min', 'Grace (min)'], ['half_day_min', 'Half day (min)'],
      ['full_day_min', 'Full day (min)'], ['week_off_days', 'Week off'], ['users', 'Users'],
      ['is_active', 'Active'],
    ], (page) => this.svc.list({ ...q, ...page }, u));
  }

  @Roles(...WEB_ROLES_ALL) @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) { return { data: await this.svc.get(id, u) }; }

  @Roles(...ADMIN_ROLES) @Post()
  async create(@Body() dto: CreateShiftDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.create(dto, u, m) };
  }

  @Roles(...ADMIN_ROLES) @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateShiftDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.update(id, dto, u, m) };
  }
}
