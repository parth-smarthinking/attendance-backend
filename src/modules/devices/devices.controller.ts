import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { exportList } from '../../common/utils/list-export';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { ADMIN_ROLES, Roles } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { DevicesService } from './devices.service';
import { DeviceDecisionDto, ListDevicesQuery } from './dto/device.dto';

/** BRD 7.4 devices (Admin). */
@ApiTags('devices')
@ApiBearerAuth()
@Roles(...ADMIN_ROLES)
@Controller('devices')
export class DevicesController {
  constructor(private readonly svc: DevicesService) {}

  @Get()
  list(@Query() q: ListDevicesQuery, @CurrentUser() u: AuthUser) { return this.svc.list(q, u); }

  @Get('export')
  export(@Query() q: ListDevicesQuery, @CurrentUser() u: AuthUser) {
    return exportList('Devices', [
      ['requested_at', 'Requested'], ['user.full_name', 'Employee'], ['platform', 'Platform'],
      ['model', 'Model'], ['os_version', 'OS'], ['app_version', 'App version'],
      ['is_rooted', 'Rooted'], ['is_emulator', 'Emulator'], ['current_approved_device.model', 'Approved device'],
      ['status', 'Status'], ['last_seen_at', 'Last seen'],
    ], (page) => this.svc.list({ ...q, ...page }, u));
  }

  @Post(':id/approve') @HttpCode(200)
  async approve(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DeviceDecisionDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.approve(id, dto.remark, u, m) };
  }

  @Post(':id/reject') @HttpCode(200)
  async reject(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DeviceDecisionDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.reject(id, dto.remark, u, m) };
  }

  @Post(':id/revoke') @HttpCode(200)
  async revoke(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DeviceDecisionDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.revoke(id, dto.remark, u, m) };
  }
}
