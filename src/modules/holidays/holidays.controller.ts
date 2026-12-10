import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { exportList } from '../../common/utils/list-export';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { ADMIN_ROLES, Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { CreateHolidayDto, ListHolidaysQuery, UpdateHolidayDto } from './dto/holiday.dto';
import { HolidaysService } from './holidays.service';

/** BRD 7.5 holidays. Read: all web roles; write: Admin. */
@ApiTags('holidays')
@ApiBearerAuth()
@Controller('holidays')
export class HolidaysController {
  constructor(private readonly svc: HolidaysService) {}

  @Roles(...WEB_ROLES_ALL) @Get()
  list(@Query() q: ListHolidaysQuery, @CurrentUser() u: AuthUser) { return this.svc.list(q, u); }

  @Roles(...WEB_ROLES_ALL) @Get('export')
  export(@Query() q: ListHolidaysQuery, @CurrentUser() u: AuthUser) {
    return exportList('Holidays', [
      ['holiday_date', 'Date'], ['name', 'Name'], ['site_name', 'Applies to'],
      ['is_optional', 'Optional'],
    ], (page) => this.svc.list({ ...q, ...page }, u));
  }

  @Roles(...ADMIN_ROLES) @Post()
  async create(@Body() dto: CreateHolidayDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.create(dto, u, m) };
  }

  @Roles(...ADMIN_ROLES) @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateHolidayDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.update(id, dto, u, m) };
  }

  @Roles(...ADMIN_ROLES) @Delete(':id') @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    await this.svc.remove(id, u, m);
  }
}
