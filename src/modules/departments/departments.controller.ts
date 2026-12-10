import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { exportList } from '../../common/utils/list-export';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { ADMIN_ROLES, Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { DepartmentsService } from './departments.service';
import { CreateDepartmentDto, ListDepartmentsQuery, UpdateDepartmentDto } from './dto/department.dto';

/** BRD 7.5 departments. Read: all web roles (filters); write: Admin. */
@ApiTags('departments')
@ApiBearerAuth()
@Controller('departments')
export class DepartmentsController {
  constructor(private readonly svc: DepartmentsService) {}

  @Roles(...WEB_ROLES_ALL) @Get()
  list(@Query() q: ListDepartmentsQuery, @CurrentUser() u: AuthUser) { return this.svc.list(q, u); }

  @Roles(...WEB_ROLES_ALL) @Get('export')
  export(@Query() q: ListDepartmentsQuery, @CurrentUser() u: AuthUser) {
    return exportList('Departments', [
      ['name', 'Name'], ['code', 'Code'], ['is_active', 'Active'],
    ], (page) => this.svc.list({ ...q, ...page }, u));
  }

  @Roles(...ADMIN_ROLES) @Post()
  async create(@Body() dto: CreateDepartmentDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.create(dto, u, m) };
  }

  @Roles(...ADMIN_ROLES) @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateDepartmentDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.update(id, dto, u, m) };
  }
}
