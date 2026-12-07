import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query, StreamableFile, UploadedFile, UseInterceptors } from '@nestjs/common';
import { exportList } from '../../common/utils/list-export';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { ADMIN_ROLES, Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { AssignShiftDto, CreateUserDto, ListUsersQuery, ReplaceSitesDto, UpdateUserDto } from './dto/user.dto';
import { UsersImportService } from './users-import.service';
import { UsersService } from './users.service';

const upload = (field: string, maxBytes: number) => UseInterceptors(FileInterceptor(field, { limits: { fileSize: maxBytes, files: 1 } }));

/** BRD 7.4. Read: Admin + Manager (own team); write: Admin (admins themselves: Super Admin only). */
@ApiTags('users')
@ApiBearerAuth()
@Controller('users')
export class UsersController {
  constructor(private readonly users: UsersService, private readonly importer: UsersImportService) {}

  @Roles(...WEB_ROLES_ALL) @Get()
  list(@CurrentUser() u: AuthUser, @Query() q: ListUsersQuery) { return this.users.list(u, q); }

  @Roles(...ADMIN_ROLES) @Post()
  async create(@Body() dto: CreateUserDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.users.create(dto, u, m) };
  }

  @Roles(...WEB_ROLES_ALL) @Get('export')
  export(@CurrentUser() u: AuthUser, @Query() q: ListUsersQuery) {
    return exportList('Users', [
      ['employee_code', 'Employee code'], ['full_name', 'Name'], ['phone', 'Phone'],
      ['email', 'Email'], ['role', 'Role'], ['department.name', 'Department'],
      ['manager.full_name', 'Manager'], ['sites', 'Sites'], ['shift.name', 'Shift'],
      ['device.status', 'Device status'], ['status', 'Status'], ['last_login_at', 'Last login'],
    ], (page) => this.users.list(u, { ...q, ...page }));
  }

  // static paths first so ":id" never swallows them
  @Roles(...ADMIN_ROLES) @Get('import/template')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Content-Disposition', 'attachment; filename="users-import-template.csv"')
  template() { return new StreamableFile(Buffer.from(this.importer.template())); }

  @Roles(...ADMIN_ROLES) @Post('import/validate') @HttpCode(200)
  @ApiConsumes('multipart/form-data') @upload('file', 1024 * 1024)
  async validateImport(@UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.importer.import(file, u, m, true) };
  }

  @Roles(...ADMIN_ROLES) @Post('import') @HttpCode(200)
  @ApiConsumes('multipart/form-data') @upload('file', 1024 * 1024)
  async import(@UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.importer.import(file, u, m) };
  }

  @Roles(...WEB_ROLES_ALL) @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) { return { data: await this.users.get(u, id) }; }

  @Roles(...ADMIN_ROLES) @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateUserDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.users.update(id, dto, u, m) };
  }

  @Roles(...ADMIN_ROLES) @Post(':id/deactivate') @HttpCode(200)
  async deactivate(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.users.deactivate(id, u, m) };
  }

  @Roles(...ADMIN_ROLES) @Post(':id/activate') @HttpCode(200)
  async activate(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.users.activate(id, u, m) };
  }

  @Roles(...ADMIN_ROLES) @Put(':id/sites')
  async sites(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ReplaceSitesDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.users.replaceSites(id, dto, u, m) };
  }

  @Roles(...ADMIN_ROLES) @Post(':id/shifts')
  async shifts(@Param('id', ParseUUIDPipe) id: string, @Body() dto: AssignShiftDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.users.assignShift(id, dto, u, m) };
  }

  @Roles(...ADMIN_ROLES) @Post(':id/photo') @HttpCode(200)
  @ApiConsumes('multipart/form-data') @upload('photo', 3 * 1024 * 1024)
  async photo(@Param('id', ParseUUIDPipe) id: string, @UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.users.setPhoto(id, file, u, m) };
  }
}
