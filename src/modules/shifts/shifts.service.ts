import { Injectable } from '@nestjs/common';
import { Prisma, type Shift } from '../../generated/prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { addDays, dateOnly, businessDateString, fromDbTime, toDbTime } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import type { CreateShiftDto, ListShiftsQuery, UpdateShiftDto } from './dto/shift.dto';

export const shiftDto = (s: Shift, users?: number) => ({
  id: s.id,
  name: s.name,
  start_time: fromDbTime(s.startTime),
  end_time: fromDbTime(s.endTime),
  is_night_shift: s.isNightShift,
  grace_min: s.graceMin,
  half_day_min: s.halfDayMin,
  full_day_min: s.fullDayMin,
  early_checkin_min: s.earlyCheckinMin,
  week_off_days: s.weekOffDays,
  is_active: s.isActive,
  ...(users !== undefined && { users }),
});

/** SHF-01..04. Edits apply to future days only: attendance_days keep their own start/end snapshot. */
@Injectable()
export class ShiftsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  async list(q: ListShiftsQuery, actor: AuthUser) {
    const where: Prisma.ShiftWhereInput = {
      companyId: actor.companyId,
      ...(q.is_active !== undefined && { isActive: q.is_active }),
      ...(q.search && { name: { contains: q.search, mode: 'insensitive' } }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.shift.findMany({ where, orderBy: parseSort(q.sort, { name: 'name' }, [{ name: 'asc' }]), ...skipTake(q) }),
      this.prisma.shift.count({ where }),
    ]);
    const today = dateOnly(businessDateString(new Date(), await this.settings.get('timezone')));
    const counts = await this.prisma.userShift.groupBy({
      by: ['shiftId'],
      where: { shiftId: { in: rows.map((r) => r.id) }, effectiveFrom: { lte: today }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: today } }] },
      _count: { _all: true },
    });
    const byShift = new Map(counts.map((c) => [c.shiftId, c._count._all]));
    return pageOf(rows.map((r) => shiftDto(r, byShift.get(r.id) ?? 0)), total, q);
  }

  async get(id: string, actor: AuthUser) {
    const s = await this.prisma.shift.findFirst({ where: { id, companyId: actor.companyId } });
    if (!s) throw new AppException('NOT_FOUND', 'Shift not found');
    return shiftDto(s);
  }

  async create(dto: CreateShiftDto, actor: AuthUser, meta: RequestMeta) {
    const data = this.toData(dto);
    this.assertMinutes(data.halfDayMin ?? 240, data.fullDayMin ?? 480);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const s = await tx.shift.create({ data: { ...data, companyId: actor.companyId } });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'shift', entityId: s.id, after: shiftDto(s), meta }, tx);
        return shiftDto(s);
      });
    } catch (e) {
      throw this.mapError(e);
    }
  }

  async update(id: string, dto: UpdateShiftDto, actor: AuthUser, meta: RequestMeta) {
    const today = businessDateString(new Date(), await this.settings.get('timezone'));
    const effectiveFrom = dateOnly(addDays(today, 1));
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM shifts WHERE id = ${id}::uuid FOR UPDATE`;
        const before = await tx.shift.findFirst({ where: { id, companyId: actor.companyId } });
        if (!before) throw new AppException('NOT_FOUND', 'Shift not found');
        const start = dto.start_time ?? fromDbTime(before.startTime);
        const end = dto.end_time ?? fromDbTime(before.endTime);
        const data = { ...this.toData({ ...dto, start_time: start, end_time: end } as CreateShiftDto), isActive: dto.is_active };
        if (dto.name === undefined) delete (data as { name?: string }).name;
        this.assertMinutes(dto.half_day_min ?? before.halfDayMin, dto.full_day_min ?? before.fullDayMin);

        // Keep the original rules for every date before the first scheduled change.
        const baselineDate = dateOnly('0001-01-01');
        await tx.shiftRevision.upsert({
          where: { shiftId_effectiveFrom: { shiftId: id, effectiveFrom: baselineDate } },
          create: { shiftId: id, effectiveFrom: baselineDate, ...this.rules(before) },
          update: {},
        });
        const s = await tx.shift.update({ where: { id }, data });
        const rules = this.rules(s);
        await tx.shiftRevision.upsert({
          where: { shiftId_effectiveFrom: { shiftId: id, effectiveFrom } },
          create: { shiftId: id, effectiveFrom, ...rules },
          update: rules,
        });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE', entityType: 'shift', entityId: id, before: shiftDto(before), after: shiftDto(s), meta }, tx);
        return shiftDto(s);
      });
    } catch (e) {
      throw this.mapError(e);
    }
  }

  private rules({ name, startTime, endTime, isNightShift, graceMin, halfDayMin, fullDayMin, earlyCheckinMin, weekOffDays }: Shift) {
    return { name, startTime, endTime, isNightShift, graceMin, halfDayMin, fullDayMin, earlyCheckinMin, weekOffDays };
  }

  private toData(dto: CreateShiftDto): Prisma.ShiftUncheckedCreateInput {
    if (dto.start_time === dto.end_time) throw new AppException('VALIDATION_ERROR', 'Shift start and end cannot be the same', { fields: ['end_time'] });
    return {
      name: dto.name?.trim(),
      startTime: toDbTime(dto.start_time),
      endTime: toDbTime(dto.end_time),
      isNightShift: dto.end_time < dto.start_time, // SHF-02: HH:mm strings compare correctly
      graceMin: dto.grace_min,
      halfDayMin: dto.half_day_min,
      fullDayMin: dto.full_day_min,
      earlyCheckinMin: dto.early_checkin_min,
      weekOffDays: dto.week_off_days ? [...dto.week_off_days].sort() : undefined,
    } as Prisma.ShiftUncheckedCreateInput;
  }

  private assertMinutes(half: number, full: number) {
    if (half > full) throw new AppException('VALIDATION_ERROR', 'half_day_min cannot exceed full_day_min', { fields: ['half_day_min'] });
  }

  private mapError(e: unknown): unknown {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return new AppException('CONFLICT', 'A shift with this name already exists');
    return e;
  }
}
