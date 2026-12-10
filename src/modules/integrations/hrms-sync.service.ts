import { Injectable, Logger } from '@nestjs/common';
import { parse } from 'csv-parse/sync';
import { Prisma, type HrmsSyncRun } from '../../generated/prisma/client';
import { pageOf, skipTake, type PageQueryDto } from '../../common/dto/pagination.dto';
import { DEFAULT_COMPANY_ID } from '../../common/access/access-scope.service';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { businessDateString, isCalendarDate } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { StorageService } from '../../infra/storage/storage.service';
import { SettingsService } from '../settings/settings.service';
import { IMPORT_COLUMNS, UsersImportService } from '../users/users-import.service';
import { UsersService } from '../users/users.service';
import type { ApiClientContext } from './api-key.guard';

export type SyncSource = 'UPLOAD' | 'API' | 'INBOX';
export type SyncRowResult = 'Created' | 'Updated' | 'Deactivated' | 'Reactivated' | 'Unchanged' | 'Error';
export interface SyncRow { row: number; employee_code: string; result: SyncRowResult; message: string | null }

/** Columns the sync adds to the CSV bulk import format (ADM-03). */
export const SYNC_COLUMNS = [...IMPORT_COLUMNS, 'status', 'date_of_leaving'] as const;
export const INBOX_PREFIX = 'hrms/inbox/';
const MAX_ROWS = 2000;
const ADMIN_ROLES = new Set(['ADMIN', 'SUPER_ADMIN']);

class FileError extends Error {}

const toDto = (r: HrmsSyncRun, withRows = false) => ({
  id: r.id, source: r.source, file_name: r.fileName, status: r.status,
  created: r.created, updated: r.updated, deactivated: r.deactivated, reactivated: r.reactivated,
  errors: r.errorCount, total_rows: r.totalRows, error_message: r.errorMessage,
  actor_id: r.actorId, api_client_id: r.apiClientId, started_at: r.startedAt, finished_at: r.finishedAt,
  ...(withRows && { results: r.results }),
});

const csvCell = (v: string) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/**
 * INT-03: joiners and leavers from the HR system, as a CSV in the bulk-import format (ADM-03) plus two columns:
 *   status          ACTIVE | INACTIVE   (INACTIVE deactivates; ACTIVE reactivates someone who was deactivated)
 *   date_of_leaving YYYY-MM-DD          (on or before today: deactivated)
 * New and changed people go through the same rules as the CSV import. The sync never creates or changes
 * Admin / Super Admin accounts. Files arrive by upload (Super Admin), by API (X-Api-Key, hrms:write) or in the
 * storage inbox `hrms/inbox/`, which a nightly job processes and moves to `hrms/processed/` or `hrms/failed/`.
 */
@Injectable()
export class HrmsSyncService {
  private readonly logger = new Logger(HrmsSyncService.name);

  constructor(
    private readonly db: PrismaService,
    private readonly importer: UsersImportService,
    private readonly users: UsersService,
    private readonly settings: SettingsService,
    private readonly storage: StorageService,
  ) {}

  template(): string {
    return SYNC_COLUMNS.join(',') + '\n'
      + 'EMP0001,Asha Patel,+919876543210,asha@example.com,EMPLOYEE,OPS,,Operator,2026-01-15,HO|PLANT,General,ACTIVE,\n'
      + 'EMP0002,,,,,,,,,,,INACTIVE,2026-12-31\n';
  }

  async list(actor: AuthUser, q: PageQueryDto) {
    const where = { companyId: actor.companyId };
    const [rows, total] = await Promise.all([
      this.db.hrmsSyncRun.findMany({ where, orderBy: [{ startedAt: 'desc' }, { id: 'desc' }], ...skipTake(q) }),
      this.db.hrmsSyncRun.count({ where }),
    ]);
    return pageOf(rows.map((r) => toDto(r)), total, q);
  }

  async get(actor: AuthUser, id: string) {
    const row = await this.db.hrmsSyncRun.findFirst({ where: { id, companyId: actor.companyId } });
    if (!row) throw new AppException('NOT_FOUND', 'Sync run not found');
    return toDto(row, true);
  }

  /** API keys act as the Super Admin who created them; that person must still be an active Super Admin. */
  async actorForApiClient(client: ApiClientContext): Promise<AuthUser> {
    const user = client.createdBy ? await this.db.user.findUnique({ where: { id: client.createdBy }, select: { id: true, role: true, status: true, deletedAt: true, companyId: true } }) : null;
    if (!user || user.role !== 'SUPER_ADMIN' || user.status !== 'ACTIVE' || user.deletedAt || user.companyId !== client.companyId) {
      throw new AppException('FORBIDDEN', 'The Super Admin who created this API key is no longer active; create a new key');
    }
    return { id: user.id, role: 'SUPER_ADMIN', companyId: user.companyId, deviceId: null, sessionId: `api-client:${client.id}` };
  }

  async run(input: { buffer: Buffer; fileName: string; source: SyncSource; actor: AuthUser; meta: RequestMeta; apiClientId?: string }) {
    const startedAt = new Date();
    const base = { companyId: input.actor.companyId, source: input.source, fileName: input.fileName.slice(0, 255), actorId: input.actor.id, apiClientId: input.apiClientId ?? null, startedAt };
    let saved: HrmsSyncRun;
    try {
      const outcome = await this.process(input.buffer, input.actor, input.meta);
      saved = await this.db.hrmsSyncRun.create({ data: {
        ...base, status: 'COMPLETED', ...outcome.counts, totalRows: outcome.rows.length,
        results: outcome.rows as unknown as Prisma.InputJsonValue, finishedAt: new Date(),
      } });
    } catch (err) {
      if (!(err instanceof FileError) && !(err instanceof AppException)) throw err;
      saved = await this.db.hrmsSyncRun.create({ data: { ...base, status: 'FAILED', errorMessage: err.message.slice(0, 1000), finishedAt: new Date() } });
    }
    return toDto(saved, true);
  }

  /**
   * Nightly: every CSV in the inbox, oldest name first. `hrms/inbox/<file>.csv` is for the default company,
   * `hrms/inbox/<COMPANY_CODE>/<file>.csv` for another company (ORG-01).
   */
  async processInbox(): Promise<number> {
    const keys = (await this.storage.list(INBOX_PREFIX)).filter((k) => k.toLowerCase().endsWith('.csv'));
    if (!keys.length) return 0;
    const day = businessDateString(new Date(), await this.settings.get('timezone'));
    for (const key of keys) {
      const rest = key.slice(INBOX_PREFIX.length);
      const code = rest.includes('/') ? rest.split('/')[0].toUpperCase() : null;
      const company = await this.db.company.findFirst({ where: code ? { code, isActive: true } : { id: DEFAULT_COMPANY_ID, isActive: true }, select: { id: true } });
      const admin = company && await this.db.user.findFirst({
        where: { companyId: company.id, role: 'SUPER_ADMIN', status: 'ACTIVE', deletedAt: null }, orderBy: { createdAt: 'asc' }, select: { id: true },
      });
      const name = rest.replace(/\//g, '_');
      let status = 'FAILED';
      if (company && admin) {
        const run = await this.run({
          buffer: await this.storage.get(key), fileName: name, source: 'INBOX',
          actor: { id: admin.id, role: 'SUPER_ADMIN', companyId: company.id, deviceId: null, sessionId: 'hrms-sync' },
          meta: { ip: null, userAgent: 'hrms-sync', requestId: null, deviceUid: null, appVersion: null },
        });
        status = run.status;
      } else {
        await this.db.hrmsSyncRun.create({ data: {
          companyId: company?.id ?? DEFAULT_COMPANY_ID, source: 'INBOX', fileName: name, status: 'FAILED', startedAt: new Date(), finishedAt: new Date(),
          errorMessage: company ? 'No active Super Admin to run the sync as' : `Unknown or inactive company "${code}"`,
        } });
      }
      await this.storage.move(key, `hrms/${status === 'COMPLETED' ? 'processed' : 'failed'}/${day}/${Date.now()}-${name}`);
      this.logger.log({ key, status }, 'HRMS inbox file processed');
    }
    return keys.length;
  }

  private async process(buffer: Buffer, actor: AuthUser, meta: RequestMeta) {
    let header: string[] = [];
    let records: Record<string, string>[];
    try {
      records = parse(buffer, { columns: (h: string[]) => { header = h.map((x) => x.trim().toLowerCase()); return header; }, skip_empty_lines: true, trim: true, bom: true, relax_column_count: false });
    } catch (e) {
      throw new FileError(`The file is not a valid CSV: ${(e as Error).message}`);
    }
    if (!header.includes('employee_code')) throw new FileError('Missing column: employee_code');
    if (records.length > MAX_ROWS) throw new FileError(`At most ${MAX_ROWS} rows per file`);
    if (new Set(header).size !== header.length) throw new FileError('The CSV has duplicate column names');

    const today = businessDateString(new Date(), await this.settings.get('timezone'));
    const codes = [...new Set(records.map((r) => (r.employee_code ?? '').trim().toUpperCase()).filter(Boolean))];
    const existing = new Map((await this.db.user.findMany({
      where: { employeeCode: { in: codes }, deletedAt: null, companyId: actor.companyId }, select: { id: true, employeeCode: true, role: true, status: true },
    })).map((u) => [u.employeeCode.toUpperCase(), u]));

    const rows: SyncRow[] = [];
    const upserts: { row: number; record: Record<string, string>; reactivate: boolean }[] = [];
    const leavers: { row: number; code: string }[] = [];
    const seen = new Set<string>();
    for (const [i, r] of records.entries()) {
      const row = i + 2;
      const code = (r.employee_code ?? '').trim().toUpperCase();
      const fail = (message: string) => rows.push({ row, employee_code: code, result: 'Error', message });
      const status = (r.status ?? '').trim().toUpperCase();
      const leaving = (r.date_of_leaving ?? '').trim();
      const user = existing.get(code);
      if (!code) { fail('employee_code is required'); continue; }
      if (seen.has(code)) { fail('This employee_code appears more than once in the file'); continue; }
      seen.add(code);
      if (status && status !== 'ACTIVE' && status !== 'INACTIVE') { fail('status must be ACTIVE or INACTIVE'); continue; }
      if (leaving && !isCalendarDate(leaving)) { fail('date_of_leaving must be YYYY-MM-DD'); continue; }
      if (ADMIN_ROLES.has((r.role ?? '').trim().toUpperCase()) || (user && ADMIN_ROLES.has(user.role))) {
        fail('HR sync does not create or change Admin accounts'); continue;
      }
      if (status === 'INACTIVE' || (leaving && leaving <= today)) {
        if (!user) fail(`Unknown employee "${code}"`);
        else leavers.push({ row, code });
        continue;
      }
      upserts.push({ row, record: r, reactivate: status === 'ACTIVE' && user?.status === 'INACTIVE' });
    }

    let created = 0, updated = 0, deactivated = 0, reactivated = 0;
    if (upserts.length) {
      const columns = header.filter((c) => c !== 'status' && c !== 'date_of_leaving');
      const csv = [columns.join(','), ...upserts.map((u) => columns.map((c) => csvCell(u.record[c] ?? '')).join(','))].join('\n') + '\n';
      // The import numbers rows of the CSV it is given; map them back to the rows of the HR file.
      const result = await this.importer.import({ buffer: Buffer.from(csv) } as Express.Multer.File, actor, meta);
      for (const r of result.results) {
        const source = upserts[r.row - 2];
        rows.push({ row: source.row, employee_code: r.employee_code, result: r.result, message: r.message });
        if (r.result !== 'Error' && source.reactivate) {
          await this.users.activate(existing.get(r.employee_code)!.id, actor, meta);
          reactivated++;
          rows[rows.length - 1].result = 'Reactivated';
        } else if (r.result === 'Created') created++;
        else if (r.result === 'Updated') updated++;
      }
    }
    for (const l of leavers) {
      const user = existing.get(l.code)!;
      if (user.status === 'INACTIVE') { rows.push({ row: l.row, employee_code: l.code, result: 'Unchanged', message: 'Already inactive' }); continue; }
      try {
        await this.users.deactivate(user.id, actor, meta);
        deactivated++;
        rows.push({ row: l.row, employee_code: l.code, result: 'Deactivated', message: null });
      } catch (err) {
        rows.push({ row: l.row, employee_code: l.code, result: 'Error', message: err instanceof Error ? err.message : 'Could not deactivate' });
      }
    }
    rows.sort((a, b) => a.row - b.row);
    return { rows, counts: { created, updated, deactivated, reactivated, errorCount: rows.filter((r) => r.result === 'Error').length } };
  }
}
