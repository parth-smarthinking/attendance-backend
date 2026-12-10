import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { ADMIN_ROLES, Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { AdjustLeave, ApplyLeave, CreateLeaveType, DecisionDto, LeaveBalanceQuery, LeaveQuery, LeaveTypesQuery, UpdateLeaveType } from './leave.dto';
import { LeaveService } from './leave.service';

@ApiTags('leave')
@Controller()
export class LeaveController {
  constructor(private readonly leave: LeaveService) {}

  @Roles(...ADMIN_ROLES) @Get('leave-types')
  listTypes(@Query() q: LeaveTypesQuery, @CurrentUser() actor: AuthUser) { return this.leave.listTypes(q, actor); }

  @Get('me/leave-types')
  ownTypes(@Query() q: LeaveTypesQuery, @CurrentUser() actor: AuthUser) { return this.leave.listTypes(q, actor, true); }

  @Roles(...ADMIN_ROLES) @Post('leave-types')
  async createType(@Body() dto: CreateLeaveType, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.leave.writeType(null, dto, actor, meta) };
  }

  @Roles(...ADMIN_ROLES) @Patch('leave-types/:id')
  async updateType(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateLeaveType, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.leave.writeType(id, dto, actor, meta) };
  }

  @Get('me/leave-balances')
  ownBalances(@Query() q: LeaveBalanceQuery, @CurrentUser() actor: AuthUser) { return this.leave.balances(actor, q, true); }

  @Roles(...WEB_ROLES_ALL) @Get('leave-balances')
  balances(@Query() q: LeaveBalanceQuery, @CurrentUser() actor: AuthUser) { return this.leave.balances(actor, q, false); }

  @Roles(...ADMIN_ROLES) @Post('leave-balances/adjust') @HttpCode(200)
  async adjust(@Body() dto: AdjustLeave, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.leave.adjust(dto, actor, meta) };
  }

  @Get('me/leave-requests')
  own(@Query() q: LeaveQuery, @CurrentUser() actor: AuthUser) { return this.leave.list(actor, q, true); }

  @Roles(...WEB_ROLES_ALL) @Get('leave-requests')
  list(@Query() q: LeaveQuery, @CurrentUser() actor: AuthUser) { return this.leave.list(actor, q, false); }

  @Post('me/leave-requests') @ApiConsumes('application/json', 'multipart/form-data')
  @UseInterceptors(FileInterceptor('attachment', { limits: { files: 1, fileSize: 4 * 1024 * 1024 } }))
  async apply(@Body() dto: ApplyLeave, @UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.leave.apply(dto, file, actor, meta) };
  }

  @Post('me/leave-requests/:id/cancel') @HttpCode(200)
  async cancel(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.leave.decide(id, 'CANCELLED', undefined, actor, meta) };
  }

  @Roles(...WEB_ROLES_ALL) @Post('leave-requests/:id/approve') @HttpCode(200)
  async approve(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.leave.decide(id, 'APPROVED', dto.remark, actor, meta) };
  }

  @Roles(...WEB_ROLES_ALL) @Post('leave-requests/:id/reject') @HttpCode(200)
  async reject(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.leave.decide(id, 'REJECTED', dto.remark, actor, meta) };
  }
}
