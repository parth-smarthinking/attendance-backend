import type { UpdateUserDto } from './dto/user.dto';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { Injectable } from '@nestjs/common';
import { parse } from 'csv-parse/sync';
import type { Prisma, UserRole } from '../../generated/prisma/client';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { businessDateString, isCalendarDate } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import { TokenService } from '../auth/token.service';
import { UsersService } from './users.service';

export const IMPORT_COLUMNS = [
  'employee_code', 'full_name', 'phone', 'email', 'role', 'department_code', 'manager_employee_code', 'designation', 'date_of_joining', 'site_codes', 'shift_name',
] as const;
const MAX_ROWS = 2000;
const DRY_RUN_COMPLETE = new Error('Roll back validated CSV');
const ROLES: UserRole[] = ['SUPER_ADMIN', 'ADMIN', 'EMPLOYEE'];

export interface ImportRowResult {
  row: number;
  employee_code: string;
  result: 'Created' | 'Updated' | 'Error';
  message: string | null;
  /** True when the employee code already exists, so the row updates that person (also on error rows). */
  existing: boolean | null;
}

type RowProblem = { field: string; message: string };

/** Every problem found in one row, so the file can be fixed in one pass. */
class RowError extends Error {
  constructor(public problems: RowProblem[], public existing: boolean | null = null) {
    super(problems.map((p) => p.message).join('; '));
  }
}

const rowError = (field: string, message: string, existing: boolean | null = null) => new RowError([{ field, message }], existing);

/** ADM-03 / W9: CSV bulk import. All-or-nothing per row: each row is its own transaction. */
@Injectable()
export class UsersImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly tokens: TokenService,
    private readonly scope: AccessScopeService,
  ) {}

  template(): string {
    return [
      IMPORT_COLUMNS.join(','),
      'EMP0001,Asha Patel,+919876543210,asha@example.com,EMPLOYEE,OPS,,Operator,2026-01-15,HO|PLANT,General',
    ].join('\n') + '\n';
  }

  async import(file: Express.Multer.File | undefined, actor: AuthUser, meta: RequestMeta, validateOnly = false) {
    if (!file) throw new AppException('VALIDATION_ERROR', 'Upload a CSV file in the "file" field', { fields: ['file'] });
    let records: Record<string, string>[];
    let header: string[] = [];
    try {
      records = parse(file.buffer, { columns: (h: string[]) => { header = h.map((x) => x.trim().toLowerCase()); return header; }, skip_empty_lines: true, trim: true, bom: true, relax_column_count: false });
    } catch (e) {
      throw new AppException('VALIDATION_ERROR', `The file is not a valid CSV: ${(e as Error).message}`, { fields: ['file'] });
    }
    if (records.length > MAX_ROWS) throw new AppException('VALIDATION_ERROR', `At most ${MAX_ROWS} rows per import`, { fields: ['file'] });
    if (new Set(header).size !== header.length) throw new AppException('VALIDATION_ERROR', 'The CSV has duplicate column names', { fields: ['file'] });
    const missing = ['employee_code', 'full_name', 'phone'].filter((c) => !header.includes(c));
    if (missing.length) throw new AppException('VALIDATION_ERROR', `Missing columns: ${missing.join(', ')}`, { fields: ['file'] });

    const today = businessDateString(new Date(), await this.settings.get('timezone'));
    const [depts, sites, shifts] = await Promise.all([
      this.prisma.department.findMany({ where: { isActive: true, companyId: actor.companyId }, select: { id: true, code: true } }),
      this.prisma.site.findMany({ where: { deletedAt: null, companyId: actor.companyId }, select: { id: true, code: true } }),
      this.prisma.shift.findMany({ where: { isActive: true, companyId: actor.companyId }, select: { id: true, name: true } }),
    ]);
    const deptByCode = new Map(depts.map((d) => [d.code.toUpperCase(), d.id]));
    const siteByCode = new Map(sites.map((s) => [s.code.toUpperCase(), s.id]));
    const shiftByName = new Map(shifts.map((s) => [s.name.toLowerCase(), s.id]));

    const results: ImportRowResult[] = [];
    const errors: { row: number; field: string; message: string }[] = [];
    let created = 0;
    let updated = 0;

    const run = async (dryRun?: Prisma.TransactionClient) => {
      for (const [i, r] of records.entries()) {
        const row = i + 2; // spreadsheet row (header is row 1)
        const code = (r.employee_code ?? '').trim().toUpperCase();
        try {
          const importRow = (tx: Prisma.TransactionClient) => this.importRow(r, code, { deptByCode, siteByCode, shiftByName, today }, actor, meta, tx);
          if (dryRun) await dryRun.$executeRaw`SAVEPOINT csv_row`;
          const outcome = dryRun ? await importRow(dryRun) : await this.prisma.$transaction(importRow);
          if (dryRun) await dryRun.$executeRaw`RELEASE SAVEPOINT csv_row`;
          if (outcome === 'Created') created++;
          else updated++;
          results.push({ row, employee_code: code, result: outcome, message: null, existing: outcome === 'Updated' });
        } catch (e) {
          if (dryRun) {
            await dryRun.$executeRaw`ROLLBACK TO SAVEPOINT csv_row`;
            await dryRun.$executeRaw`RELEASE SAVEPOINT csv_row`;
          }
          const problems = e instanceof RowError ? e.problems : this.problemsOf(e);
          for (const p of problems) errors.push({ row, ...p });
          results.push({ row, employee_code: code, result: 'Error', message: problems.map((p) => p.message).join('; '), existing: e instanceof RowError ? e.existing : null });
        }
      }
    };
    if (validateOnly) {
      try {
        await this.prisma.$transaction(async (tx) => {
          await run(tx);
          throw DRY_RUN_COMPLETE;
        }, { timeout: 120_000 });
      } catch (err) {
        if (err !== DRY_RUN_COMPLETE) throw err;
      }
      return { created, updated, errors, results, preview: records.slice(0, 20), total_rows: records.length, validation_only: true };
    }
    await run();
    return { created, updated, errors, results };
  }

  private async importRow(
    r: Record<string, string>,
    code: string,
    lookups: { deptByCode: Map<string, string>; siteByCode: Map<string, string>; shiftByName: Map<string, string>; today: string },
    actor: AuthUser,
    meta: RequestMeta,
    tx: Prisma.TransactionClient,
  ): Promise<'Created' | 'Updated'> {
    if (!code) throw rowError('employee_code', 'employee_code is required');
    if (!/^[A-Za-z0-9_-]{1,30}$/.test(code)) throw rowError('employee_code', 'employee_code must be 1-30 letters, digits, - or _');
    const existing = await tx.user.findFirst({ where: { employeeCode: code, deletedAt: null, companyId: actor.companyId }, include: { siteAssignments: true, shiftAssignments: true } });
    // Collect every problem in the row before giving up, so the preview can show them all at once.
    const problems: RowProblem[] = [];
    const bad = (field: string, message: string) => problems.push({ field, message });
    if (!existing && !r.full_name) bad('full_name', 'full_name is required');
    if (!existing && !r.phone) bad('phone', 'phone is required');

    const roleText = (r.role ?? '').trim().toUpperCase();
    const roleValid = !roleText || ROLES.includes(roleText as UserRole);
    if (!roleValid) bad('role', `role must be one of ${ROLES.join(', ')}`);
    const role = (roleValid && roleText ? roleText : existing?.role ?? 'EMPLOYEE') as UserRole;
    this.users.assertCanManageRole(actor, role);
    if (existing) this.users.assertCanManageRole(actor, existing.role);

    const departmentCode = (r.department_code ?? '').trim().toUpperCase();
    if (departmentCode && !lookups.deptByCode.has(departmentCode)) bad('department_code', `Unknown department "${departmentCode}"`);
    // an Admin only touches their own people, and their new rows always work under them
    if (existing && !(await tx.user.count({ where: { AND: [this.scope.userWhere(actor), { id: existing.id }] } }))) {
      bad('employee_code', 'This employee code is already used by someone outside your team');
    }
    let requestedManager: string | undefined;
    const managerCode = (r.manager_employee_code ?? '').trim().toUpperCase();
    if (managerCode) {
      const m = await tx.user.findFirst({ where: { employeeCode: managerCode, deletedAt: null, companyId: actor.companyId }, select: { id: true } });
      if (!m) bad('manager_employee_code', `Unknown admin "${managerCode}"`);
      requestedManager = m?.id;
    }
    let managerId: string | null | undefined;
    try {
      managerId = this.users.placement(actor, role, requestedManager, existing ? existing.managerId : undefined);
    } catch (e) {
      for (const p of this.problemsOf(e)) problems.push({ ...p, field: 'manager_employee_code' });
    }
    const joined = (r.date_of_joining ?? '').trim();
    if (joined && !isCalendarDate(joined)) bad('date_of_joining', 'date_of_joining must be YYYY-MM-DD');

    const siteIds: string[] = [];
    for (const sc of (r.site_codes ?? '').split('|').map((s) => s.trim().toUpperCase()).filter(Boolean)) {
      const id = lookups.siteByCode.get(sc);
      if (!id) bad('site_codes', `Unknown site "${sc}"`);
      else if (!siteIds.includes(id)) siteIds.push(id);
    }
    const shiftName = (r.shift_name ?? '').trim();
    const shiftId = shiftName ? lookups.shiftByName.get(shiftName.toLowerCase()) : undefined;
    if (shiftName && !shiftId) bad('shift_name', `Unknown shift "${shiftName}"`);
    if (existing?.id === actor.id && existing.role !== role) bad('role', 'You cannot change your own role');
    const tracked = role === 'EMPLOYEE';
    if (!existing && tracked) {
      if (!(r.site_codes ?? '').trim()) bad('site_codes', 'New employees need site_codes');
      if (!shiftName) bad('shift_name', 'New employees need shift_name');
    }

    let input: Awaited<ReturnType<UsersService['normalise']>> | undefined;
    try {
      input = await this.users.normalise(
        {
          employee_code: code, full_name: r.full_name || undefined, phone: r.phone || undefined,
          email: r.email ? r.email : existing ? existing.email : null,
          department_id: departmentCode ? lookups.deptByCode.get(departmentCode) : undefined,
          manager_id: managerId ?? undefined, designation: r.designation || undefined, date_of_joining: joined && isCalendarDate(joined) ? joined : undefined,
        },
        role,
        actor.companyId,
        existing?.id,
        tx,
      );
    } catch (e) {
      for (const p of this.problemsOf(e)) if (!problems.some((x) => x.field === p.field)) problems.push(p);
    }
    if (input && managerId !== undefined) Object.assign(input, { managerId });
    if (problems.length || !input) throw new RowError(problems.length ? problems : [{ field: 'row', message: 'Unexpected error' }], !!existing);

    let userId: string;
    if (existing) {
      userId = existing.id;
      await this.users.updateCore(tx, userId, input, role, { role: roleText ? (role as UpdateUserDto['role']) : undefined }, existing);
      if (role !== existing.role) await this.tokens.revokeAllForUser(userId, tx);
    } else {
      const u = await this.users.createCore(tx, { ...input, managerId: managerId ?? null, role, isAttendanceTracked: tracked, mfaEnabled: false } as never, actor);
      userId = u.id;
    }
    if (siteIds.length) await this.users.replaceSitesCore(tx, userId, siteIds, siteIds[0], actor.id);
    if (shiftId) {
      const current = existing
        ? await tx.userShift.findFirst({ where: { userId, effectiveFrom: { lte: new Date(`${lookups.today}T00:00:00Z`) }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: new Date(`${lookups.today}T00:00:00Z`) } }] }, select: { shiftId: true } })
        : null;
      if (current?.shiftId !== shiftId) await this.users.assignShiftCore(tx, userId, shiftId, joined && !existing ? joined : lookups.today, null);
    }
    const after = await tx.user.findUniqueOrThrow({ where: { id: userId }, include: { siteAssignments: true, shiftAssignments: true } });
    await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: existing ? 'UPDATE' : 'CREATE', entityType: 'user', entityId: userId, before: existing, after, reason: 'CSV import', meta }, tx);
    return existing ? 'Updated' : 'Created';
  }

  /** Field problems from an AppException (or a database error mapped to one). */
  private problemsOf(e: unknown): RowProblem[] {
    const mapped = this.users.mapError(e);
    if (!(mapped instanceof AppException)) return [{ field: 'row', message: 'Unexpected error' }];
    const details = mapped.details as { fields?: ({ field: string; message: string } | string)[]; field?: string } | undefined;
    const list = (details?.fields ?? []).map((f) => (typeof f === 'string' ? { field: f, message: mapped.message } : f));
    return list.length ? list : [{ field: details?.field ?? 'row', message: mapped.message }];
  }
}
