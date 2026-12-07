import { Body, Controller, Get, HttpCode, Module, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { IsEnum, IsOptional, IsUUID } from 'class-validator';
import { RequestStatus, type Prisma } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Meta } from '../../common/decorators/request-meta.decorator';
import { Roles, WEB_ROLES_ALL } from '../../common/decorators/roles.decorator';
import { DateRangeQuery } from '../../common/dto/date-range.dto';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { dateOnly, isCalendarDate, ymd } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AttendanceDayService } from '../attendance/core/attendance-day.service';
import { AttendanceCoreModule } from '../attendance/core/attendance-core.module';
import { AuditService } from '../audit/audit.service';
import { DecisionDto } from '../leave/leave.dto';

class OvertimeQuery extends DateRangeQuery {
  @IsOptional() @IsEnum(RequestStatus) status?: RequestStatus;
  @IsOptional() @IsUUID() user_id?: string;
}
const include = {
  user: { select: { id: true, employeeCode: true, fullName: true } },
  approver: { select: { id: true, fullName: true } },
  attendanceDay: { include: { shift: { select: { name: true } } } },
} satisfies Prisma.OvertimeRequestInclude;
function view(row: Prisma.OvertimeRequestGetPayload<{ include: typeof include }>) {
  return {
    id: row.id, user: row.user, attendance_day_id: row.attendanceDayId, attendance_date: ymd(row.attendanceDay.attendanceDate),
    shift: row.attendanceDay.shift, worked_minutes: row.attendanceDay.workedMinutes, overtime_minutes: row.overtimeMinutes,
    approved_overtime_minutes: row.attendanceDay.approvedOvertimeMinutes, status: row.status,
    approver: row.approver, approver_remark: row.approverRemark, decided_at: row.decidedAt, created_at: row.createdAt,
  };
}

@Roles(...WEB_ROLES_ALL)
@Controller('overtime-requests')
class OvertimeController {
  constructor(
    private readonly prisma: PrismaService, private readonly days: AttendanceDayService,
    private readonly scope: AccessScopeService, private readonly audit: AuditService,
  ) {}
  @Get()
  async list(@Query() q: OvertimeQuery, @CurrentUser() actor: AuthUser) {
    if (q.from && (!isCalendarDate(q.from) || q.to && q.from > q.to) || q.to && !isCalendarDate(q.to)) throw new AppException('VALIDATION_ERROR', 'Invalid date range');
    const where: Prisma.OvertimeRequestWhereInput = {
      user: this.scope.userWhere(actor), userId: q.user_id, status: q.status,
      attendanceDay: { attendanceDate: { gte: q.from ? dateOnly(q.from) : undefined, lte: q.to ? dateOnly(q.to) : undefined } },
      ...(q.search && { OR: [{ user: { fullName: { contains: q.search, mode: 'insensitive' } } }, { user: { employeeCode: { contains: q.search, mode: 'insensitive' } } }] }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.overtimeRequest.findMany({ where, include, ...skipTake(q), orderBy: parseSort(q.sort, { date: 'attendanceDay.attendanceDate', overtime_minutes: 'overtimeMinutes', status: 'status' }, [{ attendanceDay: { attendanceDate: 'desc' } }, { id: 'asc' }]) }),
      this.prisma.overtimeRequest.count({ where }),
    ]);
    return pageOf(rows.map(view), total, q);
  }
  @Post(':id/approve') @HttpCode(200)
  async approve(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.decide(id, 'APPROVED', dto.remark, actor, meta) };
  }
  @Post(':id/reject') @HttpCode(200)
  async reject(@Param('id', ParseUUIDPipe) id: string, @Body() dto: DecisionDto, @CurrentUser() actor: AuthUser, @Meta() meta: RequestMeta) {
    return { data: await this.decide(id, 'REJECTED', dto.remark, actor, meta) };
  }
  private async decide(id: string, status: 'APPROVED' | 'REJECTED', remark: string | undefined, actor: AuthUser, meta: RequestMeta) {
    return this.prisma.$transaction(async tx => {
      const subject = await tx.overtimeRequest.findFirst({ where: { id, user: this.scope.userWhere(actor) }, select: { userId: true } });
      if (!subject) throw new AppException('NOT_FOUND', 'Overtime request not found');
      if (subject.userId === actor.id) throw new AppException('FORBIDDEN', 'You cannot decide your own overtime');
      await this.days.lockUser(tx, subject.userId);
      const before = await tx.overtimeRequest.findUniqueOrThrow({ where: { id }, include });
      if (before.status === status) return view(before);
      if (before.status !== 'PENDING') throw new AppException('CONFLICT', 'This overtime request is no longer pending');
      await tx.attendanceDay.update({ where: { id: before.attendanceDayId }, data: { approvedOvertimeMinutes: status === 'APPROVED' ? before.overtimeMinutes : 0 } });
      const after = await tx.overtimeRequest.update({
        where: { id }, data: { status, approverId: actor.id, approverRemark: remark?.trim(), decidedAt: new Date() }, include,
      });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: status, entityType: 'overtime_request', entityId: id, before: view(before), after: view(after), reason: remark?.trim(), meta }, tx);
      await tx.notification.create({ data: {
        userId: before.userId, type: 'OVERTIME_DECIDED', title: 'Overtime request updated',
        body: status === 'APPROVED' ? 'Your overtime was approved.' : 'Your overtime was rejected.',
        data: { overtime_request_id: id, status },
      } });
      return view(after);
    });
  }
}

@Module({ imports: [AttendanceCoreModule], controllers: [OvertimeController] })
export class OvertimeModule {}
