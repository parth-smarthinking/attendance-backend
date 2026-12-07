import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { PrismaService } from '../../infra/prisma/prisma.service';

export interface SiteMatch {
  id: string;
  code: string;
  name: string;
  geofenceType: 'CIRCLE' | 'POLYGON';
  maxAccuracyM: number | null;
  allowedFrom: string | null; // "HH:mm"
  allowedTo: string | null;
  timezone: string;
  /** metres from the site centre (what punches.distance_from_site_m stores) */
  distanceToCenterM: number;
  /** metres outside the fence edge, 0 when inside (what the user is told) */
  distanceOutsideM: number;
  inside: boolean;
  /** accuracy circle fully inside the fence (SITE-08) */
  insideWithAccuracy: boolean;
}

type Tx = Pick<PrismaService, '$queryRaw'>;

/**
 * SITE-07: the geofence decision. Always PostGIS on the server
 * (ST_DWithin for circles, ST_Covers for polygons); the app only displays.
 * All values are bound parameters (NFR-05).
 */
@Injectable()
export class GeofenceService {
  constructor(private readonly prisma: PrismaService) {}

  /** Evaluates the point against the given ACTIVE, non-deleted sites. Nearest-by-edge first. */
  async evaluate(siteIds: string[], lat: number, lng: number, accuracyM: number, db: Tx = this.prisma): Promise<SiteMatch[]> {
    if (siteIds.length === 0) return [];
    const rows = await db.$queryRaw<
      Array<{
        id: string; code: string; name: string; geofence_type: 'CIRCLE' | 'POLYGON'; max_accuracy_m: number | null;
        allowed_from: string | null; allowed_to: string | null; timezone: string;
        dist_center: number; dist_edge: number; inside: boolean; inside_acc: boolean;
      }>
    >(Prisma.sql`
      SELECT s.id::text AS id, s.code, s.name, s.geofence_type::text AS geofence_type, s.max_accuracy_m,
             to_char(s.allowed_from, 'HH24:MI') AS allowed_from, to_char(s.allowed_to, 'HH24:MI') AS allowed_to, s.timezone,
             ST_Distance(s.center, p.g) AS dist_center,
             CASE WHEN s.geofence_type = 'CIRCLE' THEN GREATEST(ST_Distance(s.center, p.g) - s.radius_m, 0)
                  ELSE ST_Distance(s.boundary, p.g) END AS dist_edge,
             CASE WHEN s.geofence_type = 'CIRCLE' THEN ST_DWithin(s.center, p.g, s.radius_m)
                  ELSE ST_Covers(s.boundary, p.g) END AS inside,
             CASE WHEN s.geofence_type = 'CIRCLE' THEN (ST_Distance(s.center, p.g) + ${accuracyM}::float8) <= s.radius_m
                  ELSE ST_Covers(s.boundary, ST_Buffer(p.g, ${accuracyM}::float8)) END AS inside_acc
        FROM sites s
       CROSS JOIN (SELECT ST_SetSRID(ST_MakePoint(${lng}::float8, ${lat}::float8), 4326)::geography AS g) p
       WHERE s.id = ANY(${siteIds}::uuid[]) AND s.deleted_at IS NULL AND s.status = 'ACTIVE'
       ORDER BY dist_edge ASC, dist_center ASC`);
    return rows.map((r) => ({
      id: r.id, code: r.code, name: r.name, geofenceType: r.geofence_type, maxAccuracyM: r.max_accuracy_m,
      allowedFrom: r.allowed_from, allowedTo: r.allowed_to, timezone: r.timezone,
      distanceToCenterM: Number(r.dist_center), distanceOutsideM: Number(r.dist_edge),
      inside: r.inside, insideWithAccuracy: r.inside_acc,
    }));
  }
}
