import { Body, Controller, Delete, Get, HttpCode, Module, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { ADMIN_ROLES, Roles } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { CreateGroupDto, ListGroupsQuery, SetMembersDto, UpdateGroupDto } from './groups.dto';
import { GroupsService } from './groups.service';

/** Groups an admin makes of their own employees. */
@ApiTags('groups')
@ApiBearerAuth()
@Roles(...ADMIN_ROLES)
@Controller('groups')
export class GroupsController {
  constructor(private readonly svc: GroupsService) {}

  @Get()
  list(@Query() q: ListGroupsQuery, @CurrentUser() u: AuthUser) { return this.svc.list(q, u); }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) { return { data: await this.svc.get(id, u) }; }

  @Post()
  async create(@Body() dto: CreateGroupDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) { return { data: await this.svc.create(dto, u, m) }; }

  @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateGroupDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.update(id, dto, u, m) };
  }

  @Put(':id/members')
  async members(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SetMembersDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.setMembers(id, dto, u, m) };
  }

  @Delete(':id') @HttpCode(204)
  async remove(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) { await this.svc.remove(id, u, m); }
}

@Module({ controllers: [GroupsController], providers: [GroupsService] })
export class GroupsModule {}
