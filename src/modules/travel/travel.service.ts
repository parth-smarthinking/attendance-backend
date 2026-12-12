import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AccessScopeService } from '../../common/access/access-scope.service';
import { pageOf, skipTake } from '../../common/dto/pagination.dto';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { addDays, dateOnly, isCalendarDate, ymd } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AttendanceDayService } from '../attendance/core/attendance-day.service';
import { AuditService } from '../audit/audit.service';
import type { CreateTravelDto, TravelQuery } from './travel.dto';

type Tx = Prisma.TransactionClient;

const person = { select: { id: true, fullName: true, employeeCode: true } } as const;
const include = {
  user: person, approver: person,
  destinations: { orderBy: { seq: 'asc' }, include: { site: { select: { id: true, code: true, name: true } } } },
} satisfies Prisma.TravelRequestInclude;
type Row = Prisma.TravelRequestGetPayload<{ include: typeof include }>;

const who = (u: { id: string; fullName: string; employeeCode: string } | null) => u && { id: u.id, full_name: u.fullName, employee_code: u.employeeCode };

export const travelDto = (t: Row) => ({
  id: t.id, user: who(t.user), start_date: ymd(t.startDate), end_date: ymd(t.endDate), purpose: t.purpose, status: t.status,
  approver: who(t.approver), approver_remark: t.approverRemark, decided_at: t.decidedAt, created_at: t.createdAt,
  destinations: t.destinations.map((d) => ({
    id: d.id, seq: d.seq, site: d.site && { id: d.site.id, code: d.site.code, name: d.site.name },
    name: d.name, address: d.address, radius_m: d.radiusM,
    lat: d.latitude === null ? null : Number(d.latitude), lng: d.longitude === null ? null : Number(d.longitude),
  })),
});

const conflict = (message: string): never => { throw new AppException('CONFLICT', message); };
const invalid = (field: string, message: string): never => { throw new AppException('VALIDATION_ERROR', message, { fields: [{ field, message }] }); };

/**
 * Travel requests. An employee asks before travelling to one or more places; the admin they work under (or a Super
 * Admin) approves or rejects. While an approved trip covers a day, the employee may also check in and out at its
 * places, and the admin sees them as "On travel" on the live map.
 */
@Injectable()
export class TravelService {
  constructor(private readonly prisma: PrismaService, private readonly scope: AccessScopeService,
    private readonly days: AttendanceDayService, private readonly audit: AuditService) {}

  async list(actor: AuthUser, q: TravelQuery, own: boolean) {
    const where: Prisma.TravelRequestWhereInput = {
      user: own ? { id: actor.id } : { AND: [this.scope.userWhere(actor), ...(q.user_id ? [{ id: q.user_id }] : [])] },
      ...(q.status && { status: q.status }),
      // trips that overlap the range
      ...(q.to && { startDate: { lte: dateOnly(q.to) } }),
      ...(q.from && { endDate: { gte: dateOnly(q.from) } }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.travelRequest.findMany({ where, include, orderBy: [{ startDate: 'desc' }, { createdAt: 'desc' }], ...skipTake(q) }),
      this.prisma.travelRequest.count({ where }),
    ]);
    return pageOf(rows.map(travelDto), total, q);
  }

  async get(actor: AuthUser, id: string, own: boolean) {
    const row = await this.prisma.travelRequest.findFirst({ where: { id, user: own ? { id: actor.id } : this.scope.userWhere(actor) }, include });
    if (!row) throw new AppException('NOT_FOUND', 'Travel request not found');
    return travelDto(row);
  }

  async create(dto: CreateTravelDto, actor: AuthUser, meta: RequestMeta) {
    if (!isCalendarDate(dto.start_date)) invalid('start_date', 'start_date is not a real date');
    if (!isCalendarDate(dto.end_date)) invalid('end_date', 'end_date is not a real date');
    const today = await this.days.businessDate();
    if (dto.start_date < today) invalid('start_date', 'A trip cannot start in the past');
    if (dto.end_date < dto.start_date) invalid('end_date', 'end_date must be on or after start_date');
    if (dto.end_date > addDays(dto.start_date, 30)) invalid('end_date', 'A trip can be at most 31 days');
    const purpose = dto.purpose.trim();
    if (!purpose) invalid('purpose', 'Enter the purpose of the trip');

    return this.prisma.$transaction(async (tx) => {
      await this.days.lockUser(tx, actor.id);
      const user = await tx.user.findUniqueOrThrow({ where: { id: actor.id }, select: { companyId: true, managerId: true, fullName: true } });
      const siteIds = dto.destinations.flatMap((d) => (d.site_id ? [d.site_id] : []));
      const sites = new Map((await tx.site.findMany({
        where: { id: { in: siteIds }, companyId: user.companyId, deletedAt: null, status: 'ACTIVE' }, select: { id: true, name: true },
      })).map((s) => [s.id, s]));
      if (siteIds.some((id) => !sites.has(id))) invalid('destinations', 'Unknown or inactive site');

      const overlapping = await tx.travelRequest.count({
        where: { userId: actor.id, status: { in: ['PENDING', 'APPROVED'] }, startDate: { lte: dateOnly(dto.end_date) }, endDate: { gte: dateOnly(dto.start_date) } },
      });
      if (overlapping) conflict('You already have a pending or approved trip on these dates');

      const row = await tx.travelRequest.create({
        include,
        data: {
          userId: actor.id, startDate: dateOnly(dto.start_date), endDate: dateOnly(dto.end_date), purpose,
          destinations: { create: dto.destinations.map((d, i) => ({
            seq: i + 1, siteId: d.site_id ?? null,
            name: (d.name?.trim() || (d.site_id ? sites.get(d.site_id)!.name : '')).slice(0, 120),
            address: d.address?.trim() || null,
            latitude: d.site_id ? null : d.lat, longitude: d.site_id ? null : d.lng, radiusM: d.radius_m ?? 500,
          })) },
        },
      });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'travel_request', entityId: row.id, after: travelDto(row), meta }, tx);
      const places = row.destinations.map((d) => d.name).filter(Boolean).join(', ');
      const overseers = await tx.user.findMany({ where: this.scope.overseersWhere(user), select: { id: true } });
      await tx.notification.createMany({ data: overseers.map((o) => ({
        userId: o.id, type: 'TRAVEL_REQUESTED', title: 'Travel request',
        body: `${user.fullName} asks to travel${places ? ` to ${places}` : ''} ${dto.start_date === dto.end_date ? `on ${dto.start_date}` : `from ${dto.start_date} to ${dto.end_date}`}`,
        data: { travel_request_id: row.id, user_id: actor.id },
      })) });
      return travelDto(row);
    }, { timeout: 30_000 });
  }

  /** Approve / reject (the employee's admin or a Super Admin), or cancel (the employee, before the trip ends). */
  async decide(id: string, action: 'APPROVED' | 'REJECTED' | 'CANCELLED', remark: string | undefined, actor: AuthUser, meta: RequestMeta) {
    const reason = remark?.trim() || undefined;
    if (action === 'REJECTED' && !reason) invalid('remark', 'A rejection remark is required');
    const today = await this.days.businessDate();
    return this.prisma.$transaction(async (tx) => {
      const own = action === 'CANCELLED';
      const subject = await tx.travelRequest.findFirst({ where: { id, user: own ? { id: actor.id } : this.scope.userWhere(actor) }, select: { userId: true } });
      if (!subject) throw new AppException('NOT_FOUND', 'Travel request not found');
      if (!own && subject.userId === actor.id) throw new AppException('FORBIDDEN', 'You cannot decide your own travel request');
      await this.days.lockUser(tx, subject.userId);
      const before = await tx.travelRequest.findUniqueOrThrow({ where: { id }, include });
      if (before.status === action) return travelDto(before);
      if (own) {
        if (before.status !== 'PENDING' && !(before.status === 'APPROVED' && ymd(before.endDate) >= today)) conflict('This trip can no longer be cancelled');
      } else if (before.status !== 'PENDING') {
        conflict('This travel request has already been decided');
      }
      const row = await tx.travelRequest.update({
        where: { id }, include,
        data: { status: action, decidedAt: new Date(), ...(!own && { approverId: actor.id, approverRemark: reason ?? null }) },
      });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action, entityType: 'travel_request', entityId: id, before: travelDto(before), after: travelDto(row), reason, meta }, tx);
      if (!own) {
        await tx.notification.create({ data: {
          userId: before.userId, type: 'TRAVEL_DECIDED', title: 'Travel request updated',
          body: action === 'APPROVED' ? 'Your travel request was approved. You can check in at its places.' : `Your travel request was rejected: ${reason}`,
          data: { travel_request_id: id, status: action },
        } });
      }
      return travelDto(row);
    }, { timeout: 30_000 });
  }

  /** The approved trip covering a business date, if any. */
  async approvedOn(userId: string, date: string, db: Pick<Tx, 'travelRequest'> = this.prisma) {
    return db.travelRequest.findFirst({
      where: { userId, status: 'APPROVED', startDate: { lte: dateOnly(date) }, endDate: { gte: dateOnly(date) } },
      include: { destinations: { orderBy: { seq: 'asc' }, include: { site: { select: { id: true, name: true } } } } },
    });
  }

  /** GET /me/travel/sites: the company's active sites an employee may ask to visit (their own sites are left out). */
  async sitesToVisit(actor: AuthUser) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: actor.id }, select: { companyId: true } });
    const own = new Set((await this.prisma.userSite.findMany({ where: { userId: actor.id }, select: { siteId: true } })).map((s) => s.siteId));
    const rows = await this.prisma.site.findMany({
      where: { companyId: user.companyId, deletedAt: null, status: 'ACTIVE' }, select: { id: true, name: true, code: true, address: true }, orderBy: { name: 'asc' },
    });
    return rows.filter((s) => !own.has(s.id)).map((s) => ({ id: s.id, name: s.name, code: s.code, address: s.address }));
  }

  /** GET /me/travel/today: the trip the app shows on the home screen. */
  async today(actor: AuthUser) {
    const trip = await this.approvedOn(actor.id, await this.days.businessDate());
    return trip ? this.get(actor, trip.id, true) : null;
  }
}
