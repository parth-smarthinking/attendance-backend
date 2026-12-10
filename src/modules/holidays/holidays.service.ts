import { Injectable } from '@nestjs/common';
import { Prisma, type Holiday, type Site } from '../../generated/prisma/client';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { dateOnly, weekdayIndex, ymd } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import type { CreateHolidayDto, ListHolidaysQuery, UpdateHolidayDto } from './dto/holiday.dto';

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const toDto = (h: Holiday & { site?: Pick<Site, 'id' | 'name'> | null }) => ({
  id: h.id,
  holiday_date: ymd(h.holidayDate),
  day: DAY_NAMES[weekdayIndex(ymd(h.holidayDate))],
  name: h.name,
  site_id: h.siteId,
  site_name: h.site?.name ?? null, // null = all sites
  is_optional: h.isOptional,
});

/** STS-04 / BRD 7.5 holidays. A holiday with site_id applies only to users assigned to that site. */
@Injectable()
export class HolidaysService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  async list(q: ListHolidaysQuery, actor: AuthUser) {
    const year = q.year ?? Number(new Date().toLocaleDateString('en-CA', { timeZone: await this.settings.get('timezone'), year: 'numeric' }));
    const where: Prisma.HolidayWhereInput = {
      companyId: actor.companyId,
      holidayDate: { gte: dateOnly(`${year}-01-01`), lte: dateOnly(`${year}-12-31`) },
      ...(q.site_id && { OR: [{ siteId: q.site_id }, { siteId: null }] }),
      ...(q.search && { name: { contains: q.search, mode: 'insensitive' } }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.holiday.findMany({
        where, ...skipTake(q), include: { site: { select: { id: true, name: true } } },
        orderBy: [...parseSort(q.sort, { holiday_date: 'holidayDate', date: 'holidayDate', name: 'name' }, [{ holidayDate: 'asc' }]), { id: 'asc' }],
      }),
      this.prisma.holiday.count({ where }),
    ]);
    return pageOf(rows.map(toDto), total, q);
  }

  async create(dto: CreateHolidayDto, actor: AuthUser, meta: RequestMeta) {
    await this.assertSite(actor, dto.site_id);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const h = await tx.holiday.create({
          data: { holidayDate: dateOnly(dto.holiday_date), name: dto.name.trim(), siteId: dto.site_id ?? null, isOptional: dto.is_optional ?? false, companyId: actor.companyId },
          include: { site: { select: { id: true, name: true } } },
        });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'holiday', entityId: h.id, after: toDto(h), meta }, tx);
        return toDto(h);
      });
    } catch (e) {
      throw this.mapError(e);
    }
  }

  async update(id: string, dto: UpdateHolidayDto, actor: AuthUser, meta: RequestMeta) {
    const before = await this.find(id, actor);
    if (dto.site_id) await this.assertSite(actor, dto.site_id);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const h = await tx.holiday.update({
          where: { id },
          data: {
            holidayDate: dto.holiday_date ? dateOnly(dto.holiday_date) : undefined,
            name: dto.name?.trim(),
            siteId: dto.site_id,
            isOptional: dto.is_optional,
          },
          include: { site: { select: { id: true, name: true } } },
        });
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE', entityType: 'holiday', entityId: id, before: toDto(before), after: toDto(h), meta }, tx);
        return toDto(h);
      });
    } catch (e) {
      throw this.mapError(e);
    }
  }

  async remove(id: string, actor: AuthUser, meta: RequestMeta) {
    const before = await this.find(id, actor);
    await this.prisma.$transaction(async (tx) => {
      await tx.holiday.delete({ where: { id } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'DELETE', entityType: 'holiday', entityId: id, before: toDto(before), meta }, tx);
    });
  }

  private async find(id: string, actor: AuthUser) {
    const h = await this.prisma.holiday.findFirst({ where: { id, companyId: actor.companyId }, include: { site: { select: { id: true, name: true } } } });
    if (!h) throw new AppException('NOT_FOUND', 'Holiday not found');
    return h;
  }

  private async assertSite(actor: AuthUser, siteId?: string | null) {
    if (siteId && !(await this.prisma.site.count({ where: { id: siteId, deletedAt: null, companyId: actor.companyId } }))) {
      throw new AppException('VALIDATION_ERROR', 'Unknown site_id', { fields: ['site_id'] });
    }
  }

  private mapError(e: unknown): unknown {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      return new AppException('CONFLICT', 'A holiday already exists for this date and site');
    }
    return e;
  }
}
