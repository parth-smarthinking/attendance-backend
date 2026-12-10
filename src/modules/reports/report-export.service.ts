import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { z } from 'zod';
import { AlertStatus, AlertType, BlockReason, RequestStatus, ReportType as DbReportType } from '../../generated/prisma/client';
import { isCalendarDate } from '../../common/utils/time';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { Jobs, Queues } from '../../infra/queue/queues';
import { StorageService } from '../../infra/storage/storage.service';
import { FORMAT_META, renderReport, type ExportFormat } from './report-renderer';
import { INLINE_EXPORT_MAX_ROWS, type ReportFilters, type ReportType } from './report-types';
import { ReportsService } from './reports.service';

const ymd = z.string().refine(isCalendarDate, 'Expected a valid YYYY-MM-DD date');
const filtersSchema = z.object({
  date: ymd.optional(), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(), from: ymd.optional(), to: ymd.optional(),
  site_id: z.string().uuid().optional(), department_id: z.string().uuid().optional(), user_id: z.string().uuid().optional(),
  year: z.number().int().min(2000).max(2200).optional(), leave_type_id: z.string().uuid().optional(),
  status: z.enum(RequestStatus).optional(), alert_status: z.enum(AlertStatus).optional(), alert_type: z.enum(AlertType).optional(),
  reason: z.array(z.enum(BlockReason)).optional(), search: z.string().max(100).optional(), sort: z.string().max(40).optional(),
}).strict();

export type ExportOutcome = { kind: 'file'; filename: string; mime: string; body: Buffer } | { kind: 'queued'; id: string };

/** RPT-07: small exports come back directly, bigger ones run as a `report-export` job and land in MinIO. */
@Injectable()
export class ReportExportService {
  private readonly logger = new Logger(ReportExportService.name);

  constructor(
    private readonly reports: ReportsService,
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    @InjectQueue(Queues.reports) private readonly queue: Queue,
  ) {}

  /** POST /reports/export */
  async request(actor: AuthUser, type: ReportType, format: ExportFormat, rawFilters: Record<string, unknown> = {}): Promise<ExportOutcome> {
    const parsed = filtersSchema.safeParse(rawFilters);
    if (!parsed.success) throw new AppException('VALIDATION_ERROR', 'Invalid report filters', { fields: parsed.error.issues.map((i) => ({ field: i.path.join('.') || 'filters', message: i.message })) });
    const filters = parsed.data as ReportFilters;

    // fetch one row more than the inline limit: enough to know whether it is "big"
    const probe = await this.reports.run(type, actor, filters, INLINE_EXPORT_MAX_ROWS + 1);
    if (probe.rows.length <= INLINE_EXPORT_MAX_ROWS) {
      const body = await renderReport(probe, format);
      return { kind: 'file', filename: this.filename(type, format), mime: FORMAT_META[format].mime, body };
    }
    const row = await this.prisma.reportExport.create({ data: { requestedBy: actor.id, reportType: type.toUpperCase() as DbReportType, format, filters: filters as object, status: 'QUEUED' } });
    try {
      await this.queue.add(Jobs.reportExport, { exportId: row.id }, { jobId: row.id });
    } catch (err) {
      await this.prisma.reportExport.updateMany({
        where: { id: row.id, status: 'QUEUED' }, data: { status: 'FAILED', error: 'The export queue is unavailable' },
      });
      throw err;
    }
    return { kind: 'queued', id: row.id };
  }

  /** GET /reports/exports/:id: status, and a 5-minute download URL once DONE. */
  async status(actor: AuthUser, id: string) {
    const row = await this.prisma.reportExport.findFirst({ where: { id, requester: { companyId: actor.companyId } } });
    const admin = actor.role === 'SUPER_ADMIN' || actor.role === 'ADMIN';
    if (!row || (row.requestedBy !== actor.id && !admin)) throw new AppException('NOT_FOUND', 'Export not found');
    return {
      id: row.id, report_type: row.reportType, format: row.format, status: row.status, row_count: row.rowCount, error: row.error,
      created_at: row.createdAt, completed_at: row.completedAt,
      download_url: row.status === 'DONE' && row.fileKey ? await this.storage.signedGetUrl(row.fileKey, this.filename((row.reportType as string).toLowerCase() as ReportType, row.format as ExportFormat)) : null,
    };
  }

  /** The body of the `report-export` job (worker process). */
  async process(exportId: string, finalAttempt: boolean): Promise<void> {
    const row = await this.prisma.reportExport.findUnique({ where: { id: exportId }, include: { requester: { select: { id: true, role: true, status: true, deletedAt: true, companyId: true } } } });
    if (!row || row.status === 'DONE' || row.status === 'FAILED') return;
    if (row.requester.status !== 'ACTIVE' || row.requester.deletedAt || row.requester.role === 'EMPLOYEE') {
      await this.prisma.reportExport.update({ where: { id: exportId }, data: { status: 'FAILED', error: 'Requester no longer has report access' } });
      return;
    }
    await this.prisma.reportExport.update({ where: { id: exportId }, data: { status: 'RUNNING', error: null } });
    try {
      const actor: AuthUser = { id: row.requester.id, role: row.requester.role, companyId: row.requester.companyId, deviceId: null, sessionId: 'export-job' };
      const report = await this.reports.run((row.reportType as string).toLowerCase() as ReportType, actor, row.filters as ReportFilters);
      const format = row.format as ExportFormat;
      const key = `exports/${row.id}.${FORMAT_META[format].ext}`;
      await this.storage.put(key, await renderReport(report, format), FORMAT_META[format].mime);
      await this.prisma.reportExport.update({ where: { id: exportId }, data: { status: 'DONE', fileKey: key, rowCount: report.rows.length, completedAt: new Date() } });
    } catch (err) {
      this.logger.error({ err, exportId }, 'report export failed');
      // BullMQ retries; only the last failure is final
      await this.prisma.reportExport.update({ where: { id: exportId }, data: { status: finalAttempt ? 'FAILED' : 'QUEUED', error: String((err as Error).message).slice(0, 500) } });
      throw err;
    }
  }

  filename(type: ReportType, format: ExportFormat): string {
    return `${type}-report-${new Date().toISOString().slice(0, 10)}.${FORMAT_META[format].ext}`;
  }
}
