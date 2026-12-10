import { Injectable } from '@nestjs/common';
import { Prisma, type Site } from '../../generated/prisma/client';
import { AppException } from '../../common/errors/app.exception';
import { pageOf, parseSort, skipTake } from '../../common/dto/pagination.dto';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { fromDbTime, toDbTime } from '../../common/utils/time';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { SettingsService } from '../settings/settings.service';
import type { CreateSiteDto, LatLngDto, ListSitesQuery, TestPointQuery, UpdateSiteDto } from './dto/site.dto';
import { GeofenceService } from './geofence.service';

type Geo = { lat: number; lng: number; polygon: { lat: number; lng: number }[] | null };

function validTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Closed WKT ring "lng lat, ..." for ST_GeomFromText. */
function wktPolygon(points: LatLngDto[]): string {
  const ring = [...points, points[0]].map((p) => `${p.lng} ${p.lat}`).join(', ');
  return `POLYGON((${ring}))`;
}

/** SITE-01..08. Geometry is written and read with parameterised raw SQL; everything else via Prisma. */
@Injectable()
export class SitesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly geofence: GeofenceService,
  ) {}

  // ----------------------------------------------------------------- reads ---

  async list(q: ListSitesQuery, actor: AuthUser) {
    const where: Prisma.SiteWhereInput = {
      deletedAt: null,
      companyId: actor.companyId,
      ...(q.status && { status: q.status }),
      ...(q.search && { OR: [{ name: { contains: q.search, mode: 'insensitive' } }, { code: { contains: q.search, mode: 'insensitive' } }] }),
    };
    const [rows, total] = await Promise.all([
      this.prisma.site.findMany({
        where,
        orderBy: parseSort(q.sort, { code: 'code', name: 'name' }, [{ name: 'asc' }]),
        include: { _count: { select: { userSites: true } } },
        ...skipTake(q),
      }),
      this.prisma.site.count({ where }),
    ]);
    const geo = await this.geometry(rows.map((r) => r.id));
    return pageOf(rows.map((r) => this.toDto(r, geo.get(r.id)!, r._count.userSites)), total, q);
  }

  async get(id: string, actor: AuthUser) {
    const site = await this.prisma.site.findFirst({
      where: { id, deletedAt: null, companyId: actor.companyId },
      include: { _count: { select: { userSites: true } } },
    });
    if (!site) throw new AppException('NOT_FOUND', 'Site not found');
    const geo = await this.geometry([id]);
    return this.toDto(site, geo.get(id)!, site._count.userSites);
  }

  /** Full geofence DTOs for the given sites (used by /me/today and the attendance map). */
  async byIds(ids: string[], companyId?: string) {
    if (!ids.length) return [];
    const rows = await this.prisma.site.findMany({ where: { id: { in: ids }, deletedAt: null, ...(companyId && { companyId }) }, include: { _count: { select: { userSites: true } } } });
    const geo = await this.geometry(rows.map((r) => r.id));
    return rows.map((r) => this.toDto(r, geo.get(r.id)!, r._count.userSites));
  }

  async users(id: string, actor: AuthUser) {
    await this.get(id, actor);
    const rows = await this.prisma.userSite.findMany({
      where: { siteId: id, user: { deletedAt: null } },
      include: { user: { select: { id: true, employeeCode: true, fullName: true, phone: true, status: true, role: true } } },
      orderBy: { user: { fullName: 'asc' } },
    });
    return rows.map((r) => ({
      id: r.user.id, employee_code: r.user.employeeCode, full_name: r.user.fullName, phone: r.user.phone,
      status: r.user.status, role: r.user.role, is_primary: r.isPrimary,
    }));
  }

  /** W12 "Test point": would a punch at this spot be inside? */
  async testPoint(id: string, q: TestPointQuery, actor: AuthUser) {
    await this.get(id, actor);
    const [m] = await this.geofence.evaluate([id], q.lat, q.lng, q.accuracy_m ?? 0);
    if (!m) return { inside: false, distance_m: null, note: 'Site is not active' };
    return { inside: m.inside, inside_with_accuracy: m.insideWithAccuracy, distance_from_center_m: round(m.distanceToCenterM), distance_outside_m: round(m.distanceOutsideM) };
  }

  // ---------------------------------------------------------------- writes ---

  async create(dto: CreateSiteDto, actor: AuthUser, meta: RequestMeta) {
    this.assertCommon(dto);
    const radius = dto.geofence_type === 'CIRCLE' ? (dto.radius_m ?? (await this.settings.get('default_radius_m'))) : null;
    if (dto.geofence_type === 'CIRCLE' && !dto.center) throw new AppException('VALIDATION_ERROR', 'center is required for a CIRCLE site', { fields: ['center'] });
    if (dto.geofence_type === 'POLYGON') await this.assertPolygonValid(dto.polygon!);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const id = await this.insert(tx, dto, radius, actor.companyId);
        const after = await this.reload(tx, id);
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'CREATE', entityType: 'site', entityId: id, after, meta }, tx);
        return after;
      });
    } catch (e) {
      throw this.mapError(e);
    }
  }

  async update(id: string, dto: UpdateSiteDto, actor: AuthUser, meta: RequestMeta) {
    const before = await this.get(id, actor);
    this.assertCommon(dto);

    const type = dto.geofence_type ?? before.geofence_type;
    const geometryChanged = dto.geofence_type || dto.center || dto.polygon || dto.radius_m !== undefined;
    if (geometryChanged) {
      if (type === 'CIRCLE' && !(dto.center ?? before.center)) throw new AppException('VALIDATION_ERROR', 'center is required for a CIRCLE site', { fields: ['center'] });
      if (type === 'POLYGON') {
        const polygon = dto.polygon ?? (before.geofence_type === 'POLYGON' ? before.polygon : null);
        if (!polygon) throw new AppException('VALIDATION_ERROR', 'polygon is required for a POLYGON site', { fields: ['polygon'] });
        await this.assertPolygonValid(polygon);
      }
    }
    // SITE-05: no extra rule on status; inactive sites simply accept no punches.

    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.site.update({
          where: { id },
          data: {
            code: dto.code, name: dto.name?.trim(), address: dto.address, maxAccuracyM: dto.max_accuracy_m, status: dto.status, timezone: dto.timezone,
            ...(dto.allowed_from !== undefined || dto.allowed_to !== undefined
              ? { allowedFrom: dto.allowed_from ? toDbTime(dto.allowed_from) : null, allowedTo: dto.allowed_to ? toDbTime(dto.allowed_to) : null }
              : {}),
          },
        });
        if (geometryChanged) await this.writeGeometry(tx, id, dto, before, type);
        const after = await this.reload(tx, id);
        await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE', entityType: 'site', entityId: id, before, after, meta }, tx);
        return after;
      });
    } catch (e) {
      throw this.mapError(e);
    }
  }

  /** DELETE /sites/:id: soft delete, blocked while users are assigned (BRD 7.5). */
  async remove(id: string, actor: AuthUser, meta: RequestMeta) {
    const before = await this.get(id, actor);
    if (before.assigned_users > 0) {
      throw new AppException('CONFLICT', `${before.assigned_users} user(s) are still assigned to this site`, { assigned_users: before.assigned_users });
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.site.update({ where: { id }, data: { deletedAt: new Date(), status: 'INACTIVE' } });
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'DELETE', entityType: 'site', entityId: id, before, meta }, tx);
    });
  }

  // --------------------------------------------------------------- helpers ---

  private assertCommon(dto: { allowed_from?: string | null; allowed_to?: string | null; timezone?: string }) {
    if (dto.timezone && !validTimezone(dto.timezone)) throw new AppException('VALIDATION_ERROR', 'Unknown timezone', { fields: ['timezone'] });
    if (dto.allowed_from !== undefined || dto.allowed_to !== undefined) {
      if (!!dto.allowed_from !== !!dto.allowed_to) {
        throw new AppException('VALIDATION_ERROR', 'allowed_from and allowed_to must be set together', { fields: ['allowed_from', 'allowed_to'] });
      }
    }
  }

  /** SITE-03 / 7.5: 3-50 points, ST_IsValid (no self-intersection). */
  private async assertPolygonValid(points: LatLngDto[]) {
    const [r] = await this.prisma.$queryRaw<{ valid: boolean; reason: string }[]>(
      Prisma.sql`SELECT ST_IsValid(g) AS valid, ST_IsValidReason(g) AS reason FROM (SELECT ST_GeomFromText(${wktPolygon(points)}, 4326) AS g) t`,
    );
    if (!r?.valid) throw new AppException('VALIDATION_ERROR', `Polygon is not valid: ${r?.reason ?? 'unknown'}`, { fields: ['polygon'] });
  }

  private async insert(tx: Prisma.TransactionClient, dto: CreateSiteDto, radius: number | null, companyId: string): Promise<string> {
    const polygon = dto.geofence_type === 'POLYGON' ? wktPolygon(dto.polygon!) : null;
    const [row] = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
      INSERT INTO sites (company_id, code, name, address, geofence_type, center, radius_m, boundary, max_accuracy_m, allowed_from, allowed_to, timezone, status, updated_at)
      VALUES (
        ${companyId}::uuid, ${dto.code}, ${dto.name.trim()}, ${dto.address ?? null}, ${dto.geofence_type}::geofence_type,
        ${polygon === null
          ? Prisma.sql`ST_SetSRID(ST_MakePoint(${dto.center!.lng}::float8, ${dto.center!.lat}::float8), 4326)::geography`
          : Prisma.sql`ST_Centroid(ST_GeomFromText(${polygon}, 4326))::geography`},
        ${radius}::int,
        ${polygon === null ? Prisma.sql`NULL::geography` : Prisma.sql`ST_GeomFromText(${polygon}, 4326)::geography`},
        ${dto.max_accuracy_m ?? null}::int, ${dto.allowed_from ?? null}::time, ${dto.allowed_to ?? null}::time,
        ${dto.timezone ?? 'Asia/Kolkata'}, ${dto.status ?? 'ACTIVE'}::site_status, now())
      RETURNING id::text AS id`);
    return row.id;
  }

  private async writeGeometry(tx: Prisma.TransactionClient, id: string, dto: UpdateSiteDto, before: ReturnType<SitesService['toDto']>, type: 'CIRCLE' | 'POLYGON') {
    if (type === 'CIRCLE') {
      const c = dto.center ?? before.center!;
      const radius = dto.radius_m ?? before.radius_m ?? (await this.settings.get('default_radius_m'));
      await tx.$executeRaw(Prisma.sql`
        UPDATE sites SET geofence_type = 'CIRCLE', center = ST_SetSRID(ST_MakePoint(${c.lng}::float8, ${c.lat}::float8), 4326)::geography,
               radius_m = ${radius}::int, boundary = NULL, updated_at = now() WHERE id = ${id}::uuid`);
    } else {
      const polygon = wktPolygon(dto.polygon ?? before.polygon!);
      await tx.$executeRaw(Prisma.sql`
        UPDATE sites SET geofence_type = 'POLYGON', boundary = ST_GeomFromText(${polygon}, 4326)::geography,
               center = ST_Centroid(ST_GeomFromText(${polygon}, 4326))::geography, radius_m = NULL, updated_at = now()
         WHERE id = ${id}::uuid`);
    }
  }

  private async reload(tx: Prisma.TransactionClient, id: string) {
    const site = await tx.site.findUniqueOrThrow({ where: { id }, include: { _count: { select: { userSites: true } } } });
    const geo = await this.geometry([id], tx);
    return this.toDto(site, geo.get(id)!, site._count.userSites);
  }

  /** Reads centre and polygon back out of PostGIS. */
  private async geometry(ids: string[], db: Pick<PrismaService, '$queryRaw'> = this.prisma): Promise<Map<string, Geo>> {
    if (ids.length === 0) return new Map();
    const rows = await db.$queryRaw<{ id: string; lat: number; lng: number; geojson: string | null }[]>(Prisma.sql`
      SELECT id::text AS id, ST_Y(center::geometry) AS lat, ST_X(center::geometry) AS lng,
             CASE WHEN boundary IS NULL THEN NULL ELSE ST_AsGeoJSON(boundary::geometry, 7) END AS geojson
        FROM sites WHERE id = ANY(${ids}::uuid[])`);
    return new Map(
      rows.map((r) => {
        const ring: [number, number][] | undefined = r.geojson ? JSON.parse(r.geojson).coordinates[0] : undefined;
        // drop the repeated closing vertex
        const polygon = ring ? ring.slice(0, -1).map(([lng, lat]) => ({ lat, lng })) : null;
        return [r.id, { lat: r.lat, lng: r.lng, polygon }];
      }),
    );
  }

  toDto(s: Site & { _count?: { userSites: number } }, geo: Geo, assigned = 0) {
    return {
      id: s.id, code: s.code, name: s.name, address: s.address, geofence_type: s.geofenceType as 'CIRCLE' | 'POLYGON',
      center: { lat: geo.lat, lng: geo.lng }, radius_m: s.radiusM, polygon: geo.polygon,
      max_accuracy_m: s.maxAccuracyM,
      allowed_from: s.allowedFrom ? fromDbTime(s.allowedFrom) : null, allowed_to: s.allowedTo ? fromDbTime(s.allowedTo) : null,
      timezone: s.timezone, status: s.status, assigned_users: assigned,
    };
  }

  private mapError(e: unknown): unknown {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') return new AppException('CONFLICT', 'A site with this code already exists');
    return e;
  }
}

const round = (n: number) => Math.round(n * 10) / 10;
