import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { pageOf, skipTake } from '../../common/dto/pagination.dto';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import type { CreateIssueDto, IssueQuery, IssueUpdateDto } from './issues.dto';

const person = { select: { id: true, fullName: true, employeeCode: true, phone: true } } as const;
const include = { user: person, handledBy: person } satisfies Prisma.IssueReportInclude;
type Row = Prisma.IssueReportGetPayload<{ include: typeof include }>;

const who = (u: { id: string; fullName: string; employeeCode: string; phone: string | null } | null) =>
  u && { id: u.id, full_name: u.fullName, employee_code: u.employeeCode, phone: u.phone };

export const CATEGORY_LABEL = { APP_PROBLEM: 'App problem', ATTENDANCE: 'Attendance', LOCATION: 'Location', DEVICE: 'Phone / device', OTHER: 'Other' } as const;
const STATUS_LABEL = { OPEN: 'reopened', IN_PROGRESS: 'being worked on', RESOLVED: 'resolved' } as const;

export const issueDto = (r: Row) => ({
  id: r.id, user: who(r.user), category: r.category, description: r.description, status: r.status,
  platform: r.platform, device_model: r.deviceModel, os_version: r.osVersion, app_version: r.appVersion,
  admin_remark: r.adminRemark, handled_by: who(r.handledBy), resolved_at: r.resolvedAt, created_at: r.createdAt, updated_at: r.updatedAt,
});

const invalid = (field: string, message: string): never => { throw new AppException('VALIDATION_ERROR', message, { fields: [{ field, message }] }); };

/**
 * "Report an issue": an employee tells their admin something is wrong (app, attendance, location, phone). The admin
 * they work under and the Super Admins are notified, see it under Reported Issues, mark it in progress or resolved
 * with a remark, and the employee is told.
 */
@Injectable()
export class IssuesService {
  constructor(private readonly prisma: PrismaService, private readonly scope: AccessScopeService, private readonly audit: AuditService) {}

  async create(dto: CreateIssueDto, actor: AuthUser, meta: RequestMeta) {
    const description = dto.description.trim();
    if (!description) invalid('description', 'Describe the issue');
    return this.prisma.$transaction(async (tx) => {
      const user = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: { companyId: true, managerId: true, fullName: true } });
      const row = await tx.issueReport.create({
        include,
        data: {
          userId: actor.id, category: dto.category, description,
          platform: dto.platform ?? null, deviceModel: dto.device_model?.trim() || null, osVersion: dto.os_version?.trim() || null,
          appVersion: dto.app_version?.trim() || meta.appVersion || null,
        },
      });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'issue_report', entityId: row.id, after: issueDto(row), meta }, tx);
      const overseers = await tx.user.findMany({ where: this.scope.overseersWhere(user), select: { id: true } });
      await tx.notification.createMany({ data: overseers.filter((o) => o.id !== actor.id).map((o) => ({
        userId: o.id, type: 'ISSUE_REPORTED', title: 'Issue reported',
        body: `${user.fullName}: ${CATEGORY_LABEL[dto.category]} – ${description.length > 120 ? `${description.slice(0, 117)}...` : description}`,
        data: { issue_id: row.id, user_id: actor.id },
      })) });
      return issueDto(row);
    });
  }

  async list(actor: AuthUser, q: IssueQuery, own: boolean) {
    const where: Prisma.IssueReportWhereInput = {
      user: own ? { id: actor.id } : { AND: [this.scope.userWhere(actor), ...(q.user_id ? [{ id: q.user_id }] : [])] },
      ...(q.status && { status: q.status }),
      ...(q.category && { category: q.category }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.issueReport.findMany({ where, include, orderBy: { createdAt: 'desc' }, ...skipTake(q) }),
      this.prisma.issueReport.count({ where }),
    ]);
    return pageOf(rows.map(issueDto), total, q);
  }

  async get(actor: AuthUser, id: string) {
    const row = await this.prisma.issueReport.findFirst({ where: { id, user: this.scope.userWhere(actor) }, include });
    if (!row) throw new AppException('NOT_FOUND', 'Issue not found');
    return issueDto(row);
  }

  /** An admin marks it in progress, resolved (remark required) or reopens it; the employee is told. */
  async update(id: string, dto: IssueUpdateDto, actor: AuthUser, meta: RequestMeta) {
    const remark = dto.remark?.trim() || undefined;
    if (dto.status === 'RESOLVED' && !remark) invalid('remark', 'Say what was done before resolving');
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.issueReport.findFirst({ where: { id, user: this.scope.userWhere(actor) }, include });
      if (!before) throw new AppException('NOT_FOUND', 'Issue not found');
      if (before.userId === actor.id) throw new AppException('FORBIDDEN', 'You cannot handle your own report');
      if (before.status === dto.status && !remark) throw new AppException('CONFLICT', `The issue is already ${STATUS_LABEL[dto.status]}`);
      const row = await tx.issueReport.update({
        where: { id }, include,
        data: { status: dto.status, handledById: actor.id, ...(remark && { adminRemark: remark }), resolvedAt: dto.status === 'RESOLVED' ? new Date() : null },
      });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE', entityType: 'issue_report', entityId: id,
        before: issueDto(before), after: issueDto(row), reason: remark ?? null, meta }, tx);
      await tx.notification.create({ data: {
        userId: before.userId, type: 'ISSUE_UPDATED', title: 'Your reported issue was updated',
        body: `${CATEGORY_LABEL[row.category]}: ${STATUS_LABEL[dto.status]}${remark ? ` – ${remark}` : ''}`,
        data: { issue_id: id, status: dto.status },
      } });
      return issueDto(row);
    });
  }
}
