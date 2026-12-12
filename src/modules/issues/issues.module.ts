import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { CreateIssueDto, IssueQuery, IssueUpdateDto } from './issues.dto';
import { IssuesService } from './issues.service';

@ApiTags('issues')
@ApiBearerAuth()
@Controller()
export class IssuesController {
  constructor(private readonly issues: IssuesService) {}

  // ---- anyone signed in (the employee app) ----
  @Post('me/issues')
  async create(@Body() dto: CreateIssueDto, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.issues.create(dto, actor, meta) };
  }

  @Get('me/issues')
  own(@Query() q: IssueQuery, @CurrentUser() actor: AuthUser) { return this.issues.list(actor, q, true); }

  // ---- admins (web) ----
  @Roles(...WEB_ROLES_ALL) @Get('issues')
  list(@Query() q: IssueQuery, @CurrentUser() actor: AuthUser) { return this.issues.list(actor, q, false); }

  @Roles(...WEB_ROLES_ALL) @Get('issues/:id')
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: AuthUser) { return { data: await this.issues.get(actor, id) }; }

  @Roles(...WEB_ROLES_ALL) @Post('issues/:id/status') @HttpCode(200)
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: IssueUpdateDto, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.issues.update(id, dto, actor, meta) };
  }
}

@Module({ controllers: [IssuesController], providers: [IssuesService] })
export class IssuesModule {}
