import { Body, Controller, Get, Patch } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { ADMIN_ROLES, Roles } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { SettingsService } from './settings.service';

/** BRD 7.8: read for Super Admin + Admin, write for Super Admin only. */
@ApiTags('system')
@ApiBearerAuth()
@Controller('settings')
export class SettingsController {
  constructor(private readonly settings: SettingsService) {}

  @Roles(...ADMIN_ROLES) @Get()
  async all() { return { data: await this.settings.listAll() }; }

  /** Body: `{ "max_accuracy_m": 40, "auto_approve_first_device": false }` */
  @Roles('SUPER_ADMIN') @Patch()
  async update(@Body() body: Record<string, unknown>, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.settings.update(body, u, m) };
  }
}
