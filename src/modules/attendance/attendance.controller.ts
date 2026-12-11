import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, UploadedFile, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { AnyFilesInterceptor, FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { exportList } from '../../common/utils/list-export';
import { RateGroup } from '../../common/guards/user-throttler.guard';
import { ValidateDeviceInHandler } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { ADMIN_ROLES, Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { AttendanceAdminService } from './attendance-admin.service';
import {
  DateParam, EditAttendanceDto, HolidayRangeQuery, ListAttendanceQuery, ListBlockedQuery, ListPunchesQuery, MonthQuery, PushTokenDto, ReviewPunchDto,
} from './dto/attendance.dto';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AppException } from '../../common/errors/app.exception';
import { ClientEventDto, OfflinePunchDto, PunchDto } from './dto/punch.dto';
import { MeService } from './me.service';
import { PunchService } from './punch.service';

// multipart limit is above the 2 MB rule so an oversize selfie gets SELFIE_INVALID (and a blocked row), not a bare 413
const selfieUpload = () => UseInterceptors(FileInterceptor('selfie', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } }));
/** BRD 7.1: punch endpoints 10/min per user */
const PUNCH_LIMIT = { default: { limit: 10, ttl: 60_000 } };

/** Mobile: punches and own history (BRD 7.3). Admin accounts that are also tracked use the same routes. */
@ApiTags('attendance')
@ApiBearerAuth()
@Controller()
export class AttendanceController {
  constructor(private readonly punches: PunchService, private readonly me: MeService) {}

  @ValidateDeviceInHandler() @RateGroup('punch') @Throttle(PUNCH_LIMIT) @Post('attendance/check-in') @ApiConsumes('multipart/form-data') @selfieUpload()
  async checkIn(@Body() dto: PunchDto, @UploadedFile() selfie: Express.Multer.File | undefined, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.punches.punch('CHECK_IN', u, dto, selfie, m) };
  }

  @ValidateDeviceInHandler() @RateGroup('punch') @Throttle(PUNCH_LIMIT) @Post('attendance/check-out') @ApiConsumes('multipart/form-data') @selfieUpload()
  async checkOut(@Body() dto: PunchDto, @UploadedFile() selfie: Express.Multer.File | undefined, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.punches.punch('CHECK_OUT', u, dto, selfie, m) };
  }

  @ValidateDeviceInHandler() @RateGroup('punch') @Throttle(PUNCH_LIMIT) @Post('attendance/break-out') @ApiConsumes('multipart/form-data') @selfieUpload()
  async breakOut(@Body() dto: PunchDto, @UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.punches.punch('BREAK_OUT', actor, dto, file, meta) };
  }

  @ValidateDeviceInHandler() @RateGroup('punch') @Throttle(PUNCH_LIMIT) @Post('attendance/break-in') @ApiConsumes('multipart/form-data') @selfieUpload()
  async breakIn(@Body() dto: PunchDto, @UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.punches.punch('BREAK_IN', actor, dto, file, meta) };
  }

  @ValidateDeviceInHandler() @RateGroup('punch') @Throttle(PUNCH_LIMIT) @Post('attendance/sync') @HttpCode(200)
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(AnyFilesInterceptor({ limits: { files: 20, fields: 1, fieldSize: 64 * 1024, fileSize: 2 * 1024 * 1024 } }))
  async sync(@Body('punches') input: string, @UploadedFiles() uploads: Express.Multer.File[], @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    let parsed: unknown;
    try { parsed = JSON.parse(input); } catch { throw new AppException('VALIDATION_ERROR', 'Send punches as a JSON array'); }
    if (!Array.isArray(parsed) || parsed.length < 1 || parsed.length > 20) throw new AppException('VALIDATION_ERROR', 'Submit 1 to 20 offline punches');
    const validFiles = new Map(uploads.map(file => [file.fieldname, file]));
    if (validFiles.size !== uploads.length || uploads.some(file => !/^selfie_\d+$/.test(file.fieldname) || Number(file.fieldname.slice(7)) >= parsed.length)) {
      throw new AppException('VALIDATION_ERROR', 'Use one selfie_<index> file per item');
    }
    const results = new Array(parsed.length);
    const queue: { index: number; dto: OfflinePunchDto }[] = [];
    for (const [index, item] of parsed.entries()) {
      const dto = item && typeof item === 'object' && !Array.isArray(item) ? plainToInstance(OfflinePunchDto, item) : null;
      if (!dto || validateSync(dto, { whitelist: true, forbidNonWhitelisted: true }).length) {
        results[index] = { index, error: { code: 'VALIDATION_ERROR', message: 'Invalid punch fields' } };
      } else queue.push({ index, dto });
    }
    queue.sort((a, b) => Date.parse(a.dto.location_time) - Date.parse(b.dto.location_time));
    for (const { index, dto } of queue) {
      try {
        const data = await this.punches.punch(dto.punch_type, actor, dto, validFiles.get('selfie_' + index), meta, true);
        results[index] = { index, idempotency_key: dto.idempotency_key, data };
      } catch (err) {
        results[index] = {
          index, idempotency_key: dto.idempotency_key,
          error: err instanceof AppException ? err.getResponse() : { code: 'INTERNAL_ERROR', message: 'Punch failed. Retry using the same key.' },
        };
      }
    }
    return { data: results };
  }

  @Throttle(PUNCH_LIMIT) @Post('attendance/client-events') @HttpCode(204)
  async clientEvent(@Body() dto: ClientEventDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    await this.punches.clientEvent(u, dto, m);
  }

  @Get('me/today')
  async today(@CurrentUser() u: AuthUser) { return { data: await this.me.today(u) }; }

  @Get('me/attendance')
  async month(@Query() q: MonthQuery, @CurrentUser() u: AuthUser) { return { data: await this.me.month(u, q.month) }; }

  @Get('me/holidays')
  async holidays(@Query() q: HolidayRangeQuery, @CurrentUser() u: AuthUser) { return { data: await this.me.holidays(u, q.from, q.to) }; }

  @Get('me/attendance/:date')
  async day(@Param() p: DateParam, @CurrentUser() u: AuthUser) { return { data: await this.me.day(u, p.date) }; }

  @Patch('me/device/push-token') @HttpCode(204)
  async pushToken(@Body() dto: PushTokenDto, @CurrentUser() u: AuthUser) { await this.me.savePushToken(u, dto.push_token); }

  @Get('me/profile')
  async profile(@CurrentUser() u: AuthUser) { return { data: await this.me.profile(u) }; }
}

/** Web: attendance days, punches and blocked attempts (BRD 7.6). Managers see their own team only. */
@ApiTags('attendance')
@ApiBearerAuth()
@Controller()
export class AttendanceAdminController {
  constructor(private readonly admin: AttendanceAdminService) {}

  @Roles(...WEB_ROLES_ALL) @Get('attendance')
  list(@CurrentUser() u: AuthUser, @Query() q: ListAttendanceQuery) { return this.admin.list(u, q); }

  @Roles(...WEB_ROLES_ALL) @Get('attendance/export')
  exportAttendance(@CurrentUser() u: AuthUser, @Query() q: ListAttendanceQuery) {
    return exportList('Attendance', [
      ['date', 'Date'], ['user.employee_code', 'Employee code'], ['user.full_name', 'Employee name'],
      ['department.name', 'Department'], ['shift.name', 'Shift'], ['check_in_at', 'Check-in'], ['check_out_at', 'Check-out'],
      ['check_in_site.name', 'In site'], ['check_out_site.name', 'Out site'], ['worked_minutes', 'Worked minutes'],
      ['late_minutes', 'Late min'], ['early_exit_minutes', 'Early exit min'], ['status', 'Status'],
      ['flags.is_auto_checkout', 'Auto check-out'], ['flags.is_manually_edited', 'Manually edited'], ['flags.worked_on_off_day', 'Off-day work'],
    ], (page) => this.admin.list(u, { ...q, ...page }));
  }

  @Roles(...WEB_ROLES_ALL) @Get('punches/export')
  exportPunches(@CurrentUser() u: AuthUser, @Query() q: ListPunchesQuery) {
    return exportList('Punches', [
      ['server_time', 'Time'], ['user.full_name', 'Employee'], ['punch_type', 'Type'], ['source', 'Source'], ['site.name', 'Site'],
      ['distance_from_site_m', 'Distance (m)'], ['accuracy_m', 'Accuracy (m)'], ['latitude', 'Latitude'], ['longitude', 'Longitude'],
      ['device.model', 'Device'], ['time_mismatch', 'Time mismatch'], ['review_status', 'Review'],
    ], (page) => this.admin.punches(u, { ...q, ...page }));
  }

  @Roles(...WEB_ROLES_ALL) @Get('blocked-attempts/export')
  exportBlocked(@CurrentUser() u: AuthUser, @Query() q: ListBlockedQuery) {
    return exportList('Blocked attempts', [
      ['server_time', 'Time'], ['user.full_name', 'Employee'], ['attempt_type', 'Attempt'], ['reason', 'Reason'],
      ['nearest_site.name', 'Nearest site'], ['distance_from_site_m', 'Distance (m)'], ['accuracy_m', 'Accuracy (m)'],
      ['latitude', 'Latitude'], ['longitude', 'Longitude'], ['device_uid', 'Device'], ['is_mocked', 'Mocked'],
      ['is_rooted', 'Rooted'], ['source', 'Source'],
    ], (page) => this.admin.blocked(u, { ...q, ...page }));
  }

  @Roles(...WEB_ROLES_ALL) @Get('attendance/:id')
  async detail(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) { return { data: await this.admin.detail(u, id) }; }

  @Roles(...ADMIN_ROLES) @Patch('attendance/:id')
  async edit(@Param('id', ParseUUIDPipe) id: string, @Body() dto: EditAttendanceDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.admin.edit(u, id, dto, m) };
  }

  @Roles(...WEB_ROLES_ALL) @Get('punches')
  punches(@CurrentUser() u: AuthUser, @Query() q: ListPunchesQuery) { return this.admin.punches(u, q); }

  @Roles(...ADMIN_ROLES) @Patch('punches/:id/review')
  async review(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReviewPunchDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.admin.review(u, id, dto, m) };
  }

  @Roles(...WEB_ROLES_ALL) @Get('blocked-attempts')
  blocked(@CurrentUser() u: AuthUser, @Query() q: ListBlockedQuery) { return this.admin.blocked(u, q); }
}
