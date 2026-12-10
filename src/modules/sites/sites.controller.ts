import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { exportList } from '../../common/utils/list-export';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { ADMIN_ROLES, Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { CreateSiteDto, ListSitesQuery, TestPointQuery, UpdateSiteDto } from './dto/site.dto';
import { SitesService } from './sites.service';

/** BRD 7.5 sites. Read: all web roles (filters); write: Admin. */
@ApiTags('sites')
@ApiBearerAuth()
@Controller('sites')
export class SitesController {
  constructor(private readonly svc: SitesService) {}

  @Roles(...WEB_ROLES_ALL) @Get()
  list(@Query() q: ListSitesQuery, @CurrentUser() u: AuthUser) { return this.svc.list(q, u); }

  @Roles(...ADMIN_ROLES) @Post()
  async create(@Body() dto: CreateSiteDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.create(dto, u, m) };
  }

  @Roles(...WEB_ROLES_ALL) @Get('export')
  export(@Query() q: ListSitesQuery, @CurrentUser() u: AuthUser) {
    return exportList('Sites', [
      ['code', 'Code'], ['name', 'Name'], ['address', 'Address'],
      ['geofence_type', 'Fence type'], ['radius_m', 'Radius (m)'], ['max_accuracy_m', 'Accuracy limit (m)'],
      ['allowed_from', 'Allowed from'], ['allowed_to', 'Allowed to'], ['assigned_users', 'Assigned users'],
      ['status', 'Status'],
    ], (page) => this.svc.list({ ...q, ...page }, u));
  }

  @Roles(...WEB_ROLES_ALL) @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) { return { data: await this.svc.get(id, u) }; }

  @Roles(...ADMIN_ROLES) @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateSiteDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.update(id, dto, u, m) };
  }

  @Roles(...ADMIN_ROLES) @Delete(':id') @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    await this.svc.remove(id, u, m);
  }

  @Roles(...ADMIN_ROLES) @Get(':id/users')
  async users(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) { return { data: await this.svc.users(id, u) }; }

  /** W12 "Test point" tool. */
  @Roles(...ADMIN_ROLES) @Get(':id/test-point')
  async testPoint(@Param('id', ParseUUIDPipe) id: string, @Query() q: TestPointQuery, @CurrentUser() u: AuthUser) { return { data: await this.svc.testPoint(id, q, u) }; }
}
