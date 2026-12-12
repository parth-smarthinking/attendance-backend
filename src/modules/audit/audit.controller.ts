import { AccessScopeService } from '../../common/access/access-scope.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { AuthUser } from '../../common/types/auth-user';
import { Controller, Get, Query } from '@nestjs/common';
import { exportList } from '../../common/utils/list-export';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/decorators/roles.decorator';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import { Prisma } from '../../generated/prisma/client';
import { SettingsService } from '../settings/settings.service';
import { addDays, zonedInstant } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { ListAuditLogsQuery } from './dto/audit.dto';

/** AUD-02: read only. There is deliberately no create/update/delete route (and a DB trigger enforces it). */
@ApiTags('system')
@ApiBearerAuth()
/** Super Admin only: the log covers every admin's actions, not one team's. */
@Roles('SUPER_ADMIN')
@Controller('audit-logs')
export class AuditController {
  constructor(private readonly prisma: PrismaService, private readonly settings: SettingsService, private readonly scope: AccessScopeService) {}

  @Get('export')
  export(@Query() q: ListAuditLogsQuery, @CurrentUser() u: AuthUser) {
    return exportList('Audit log', [
      ['created_at', 'Time'], ['actor.full_name', 'Actor'], ['actor_role', 'Role'],
      ['action', 'Action'], ['entity_type', 'Entity type'], ['entity_id', 'Entity'],
      ['reason', 'Reason'], ['ip_address', 'IP'], ['before', 'Before'],
      ['after', 'After'],
    ], (page) => this.list({ ...q, ...page }, u));
  }

  @Get()
  async list(@Query() q: ListAuditLogsQuery, @CurrentUser() u: AuthUser) {
    const timezone = await this.settings.get('timezone');
    const dateOnly = (value: string) => value.length === 10;
    const where: Prisma.AuditLogWhereInput = {
      // ORG-01: with several companies, only actions taken by the admin's own company (system jobs are left out)
      ...(await this.scope.multiCompany() && { actor: { companyId: u.companyId } }),
      ...((q.from || q.to) && { createdAt: { ...(q.from && { gte: dateOnly(q.from) ? zonedInstant(q.from, '00:00', timezone) : new Date(q.from) }), ...(q.to && (dateOnly(q.to) ? { lt: zonedInstant(addDays(q.to, 1), '00:00', timezone) } : { lte: new Date(q.to) })) } }),
      ...(q.actor_id && { actorId: q.actor_id }),
      ...(q.entity_type && { entityType: q.entity_type }),
      ...(q.entity_id && { entityId: q.entity_id }),
      ...(q.action && { action: q.action }),
      ...(q.search && { OR: [
        { action: { contains: q.search, mode: 'insensitive' } },
        { entityType: { contains: q.search, mode: 'insensitive' } },
        { actor: { fullName: { contains: q.search, mode: 'insensitive' } } },
      ] }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where, orderBy: [...parseSort(q.sort, { time: 'createdAt', created_at: 'createdAt' }, [{ createdAt: 'desc' }]), { id: 'desc' }], ...skipTake(q),
        include: { actor: { select: { id: true, fullName: true, employeeCode: true } } },
      }),
      this.prisma.auditLog.count({ where }),
    ]);
    return pageOf(
      rows.map((r) => ({
        id: r.id.toString(), created_at: r.createdAt,
        actor: r.actor && { id: r.actor.id, full_name: r.actor.fullName, employee_code: r.actor.employeeCode }, actor_role: r.actorRole,
        action: r.action, entity_type: r.entityType, entity_id: r.entityId, reason: r.reason,
        before: r.beforeData, after: r.afterData, ip_address: r.ipAddress, user_agent: r.userAgent, request_id: r.requestId,
      })),
      total, q,
    );
  }
}
