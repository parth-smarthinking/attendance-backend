import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, Res, StreamableFile } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import { pageOf, type PageQueryDto } from '../../common/dto/pagination.dto';
import type { AuthUser } from '../../common/types/auth-user';
import {
  AlertsReportQuery, LeaveBalanceReportQuery, LeaveRegisterReportQuery, WorkflowReportQuery, BlockedReportQuery, DailyReportQuery, ExportReportDto, MusterReportQuery, PayrollReportQuery, PunchAuditReportQuery, RangeReportQuery,
} from './dto/report.dto';
import { ReportExportService } from './report-export.service';
import type { ReportFilters, ReportType } from './report-types';
import { ReportsService } from './reports.service';

/** BRD 7.7. Admin and Manager (team only, enforced inside ReportsService). Previews are paginated: `{ data: { columns, rows }, meta }`. */
@ApiTags('reports')
@ApiBearerAuth()
@Roles(...WEB_ROLES_ALL)
@Controller('reports')
export class ReportsController {
  constructor(private readonly reports: ReportsService, private readonly exports: ReportExportService) {}

  @Get('daily') daily(@CurrentUser() u: AuthUser, @Query() q: DailyReportQuery) { return this.preview('daily', u, q, q); }
  @Get('muster') muster(@CurrentUser() u: AuthUser, @Query() q: MusterReportQuery) { return this.preview('muster', u, q, q); }
  @Get('late') late(@CurrentUser() u: AuthUser, @Query() q: RangeReportQuery) { return this.preview('late', u, q, q); }
  @Get('blocked') blocked(@CurrentUser() u: AuthUser, @Query() q: BlockedReportQuery) { return this.preview('blocked', u, q, q); }
  @Get('punch-audit') punchAudit(@CurrentUser() u: AuthUser, @Query() q: PunchAuditReportQuery) { return this.preview('punch_audit', u, q, q); }
  @Get('payroll') payroll(@CurrentUser() u: AuthUser, @Query() q: PayrollReportQuery) { return this.preview('payroll', u, q, q); }

  @Get('leave-register') leaveRegister(@CurrentUser() u: AuthUser, @Query() q: LeaveRegisterReportQuery) { return this.preview('leave_register', u, q, q); }
  @Get('leave-balance') leaveBalance(@CurrentUser() u: AuthUser, @Query() q: LeaveBalanceReportQuery) { return this.preview('leave_balance', u, q, q); }
  @Get('regularization') regularization(@CurrentUser() u: AuthUser, @Query() q: WorkflowReportQuery) { return this.preview('regularization', u, q, q); }
  @Get('overtime') overtime(@CurrentUser() u: AuthUser, @Query() q: WorkflowReportQuery) { return this.preview('overtime', u, q, q); }
  @Get('alerts') alerts(@CurrentUser() u: AuthUser, @Query() q: AlertsReportQuery) { return this.preview('alerts', u, q, q); }

  /** Small exports are returned as the file itself (200); big ones are queued (202 with an export id). */
  @Post('export')
  @HttpCode(200)
  async export(@Body() dto: ExportReportDto, @CurrentUser() u: AuthUser, @Res({ passthrough: true }) res: Response) {
    const out = await this.exports.request(u, dto.report_type, dto.format, dto.filters);
    if (out.kind === 'queued') {
      res.status(202);
      return { data: { id: out.id, status: 'QUEUED' } };
    }
    res.set({ 'Content-Type': out.mime, 'Content-Disposition': `attachment; filename="${out.filename}"` });
    return new StreamableFile(out.body);
  }

  @Get('exports/:id')
  async exportStatus(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() u: AuthUser) {
    return { data: await this.exports.status(u, id) };
  }

  private async preview(type: ReportType, actor: AuthUser, q: PageQueryDto, filters: object) {
    const report = await this.reports.run(type, actor, pick(filters as Record<string, unknown>));
    const start = (q.page - 1) * q.limit;
    return { ...pageOf([], report.rows.length, q), data: { title: report.title, columns: report.columns, rows: report.rows.slice(start, start + q.limit) } };
  }
}

/** Drop pagination fields and undefined values from a query object. */
function pick(q: Record<string, unknown>): ReportFilters {
  const { page: _p, limit: _l, ...rest } = q as Record<string, unknown>;
  return Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as ReportFilters;
}
