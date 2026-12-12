import { Body, Controller, Get, Header, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query, Req, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiConsumes, ApiHeader, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { ReportsService } from '../reports/reports.service';
import type { ReportResult } from '../reports/report-types';
import { ApiClientsService } from './api-clients.service';
import { ApiKeyGuard, RequireApiScope, type ApiClientContext } from './api-key.guard';
import { CreateApiClientDto, CreateWebhookDto, DeliveriesQuery, PayrollQuery, UpdateApiClientDto, UpdateWebhookDto } from './integrations.dto';
import { WebhooksService } from './webhooks.service';
import { HrmsSyncService } from './hrms-sync.service';
import { PageQueryDto } from '../../common/dto/pagination.dto';
import { AppException } from '../../common/errors/app.exception';

const hrmsUpload = () => FileInterceptor('file', { limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

/** API keys: Super Admin only (system configuration in the BRD 3 permission matrix). */
@ApiTags('integrations')
@ApiBearerAuth()
@Controller('api-clients')
export class ApiClientsController {
  constructor(private readonly svc: ApiClientsService) {}

  @Roles('SUPER_ADMIN') @Get()
  list(@CurrentUser() u: AuthUser) { return this.svc.list(u); }

  @Roles('SUPER_ADMIN') @Post()
  async create(@Body() dto: CreateApiClientDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.create(dto, u, m) };
  }

  /** Not in BRD 10.3: rename or revoke a key (the Integrations page shows its status). */
  @Roles('SUPER_ADMIN') @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateApiClientDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.update(id, dto, u, m) };
  }
}

@ApiTags('integrations')
@ApiBearerAuth()
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly svc: WebhooksService) {}

  @Roles('SUPER_ADMIN') @Get()
  list(@CurrentUser() u: AuthUser) { return this.svc.list(u); }

  @Roles('SUPER_ADMIN') @Post()
  async create(@Body() dto: CreateWebhookDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.create(dto, u, m) };
  }

  @Roles('SUPER_ADMIN') @Patch(':id')
  async update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateWebhookDto, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    return { data: await this.svc.update(id, dto, u, m) };
  }

  @Roles('SUPER_ADMIN') @Get(':id/deliveries')
  deliveries(@Param('id', ParseUUIDPipe) id: string, @Query() q: DeliveriesQuery, @CurrentUser() u: AuthUser) { return this.svc.deliveries(id, q, u); }
}

/** INT-01: payroll summary for outside systems. Authenticated by X-Api-Key with the payroll:read scope, not a user token. */
@ApiTags('integrations')
@ApiHeader({ name: 'X-Api-Key', required: true })
@Controller('integrations')
export class IntegrationsController {
  constructor(private readonly reports: ReportsService, private readonly hrms: HrmsSyncService) {}

  /** INT-03: the HR system pushes a joiners/leavers CSV (scope hrms:write). Runs at once; returns the run. */
  @Public() @UseGuards(ApiKeyGuard) @RequireApiScope('hrms:write') @Post('hrms/files') @HttpCode(200) @ApiConsumes('multipart/form-data')
  @UseInterceptors(hrmsUpload())
  async hrmsFile(@UploadedFile() file: Express.Multer.File | undefined, @Req() req: Request & { apiClient: ApiClientContext }, @Meta() m: RequestMeta) {
    if (!file?.size) throw new AppException('VALIDATION_ERROR', 'Upload a CSV file in the "file" field', { fields: ['file'] });
    const actor = await this.hrms.actorForApiClient(req.apiClient);
    return { data: await this.hrms.run({ buffer: file.buffer, fileName: file.originalname || 'hrms.csv', source: 'API', actor, meta: m, apiClientId: req.apiClient.id }) };
  }

  @Public() @UseGuards(ApiKeyGuard) @RequireApiScope('payroll:read') @Get('payroll')
  async payroll(@Query() q: PayrollQuery, @Req() req: Request & { apiClient: ApiClientContext }, @Res({ passthrough: true }) res: Response) {
    // An API client sees the whole organisation, like a Super Admin's report.
    const actor: AuthUser = { id: req.apiClient.createdBy ?? req.apiClient.id, role: 'SUPER_ADMIN', companyId: req.apiClient.companyId, deviceId: null, sessionId: `api-client:${req.apiClient.id}` };
    const report = await this.reports.run('payroll', actor, { month: q.month, department_id: q.department_id });
    if (q.format === 'csv') {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="payroll-${q.month}.csv"`);
      return toCsv(report);
    }
    return { data: { month: q.month, columns: report.columns.map(({ key, header }) => ({ key, header })), rows: report.rows } };
  }
}

/** INT-03 sync runs: Super Admin uploads a file by hand and sees the history of every run. */
@ApiTags('integrations')
@ApiBearerAuth()
@Controller('hrms-sync')
export class HrmsSyncController {
  constructor(private readonly svc: HrmsSyncService) {}

  @Roles('SUPER_ADMIN') @Get('template') @Header('Content-Type', 'text/csv; charset=utf-8') @Header('Content-Disposition', 'attachment; filename="hrms-sync-template.csv"')
  template() { return this.svc.template(); }

  @Roles('SUPER_ADMIN') @Get('runs')
  list(@Query() q: PageQueryDto, @CurrentUser() u: AuthUser) { return this.svc.list(u, q); }

  @Roles('SUPER_ADMIN') @Get('runs/:id')
  async get(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) { return { data: await this.svc.get(u, id) }; }

  @Roles('SUPER_ADMIN') @Post('runs') @ApiConsumes('multipart/form-data') @UseInterceptors(hrmsUpload())
  async upload(@UploadedFile() file: Express.Multer.File | undefined, @CurrentUser() u: AuthUser, @Meta() m: RequestMeta) {
    if (!file?.size) throw new AppException('VALIDATION_ERROR', 'Upload a CSV file in the "file" field', { fields: ['file'] });
    return { data: await this.svc.run({ buffer: file.buffer, fileName: file.originalname || 'hrms.csv', source: 'UPLOAD', actor: u, meta: m }) };
  }
}

/** RFC 4180 CSV; cells that start with = + - @ are prefixed so spreadsheets do not run them as formulas. */
export function toCsv(report: ReportResult): string {
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? '' : String(v);
    if (typeof v === 'string' && /^[=+\-@]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [report.columns.map((c) => cell(c.key)).join(',')];
  for (const row of report.rows) lines.push(report.columns.map((c) => cell(row[c.key])).join(','));
  return lines.join('\r\n') + '\r\n';
}
