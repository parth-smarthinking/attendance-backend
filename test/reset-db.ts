import type { PrismaService } from '../src/infra/prisma/prisma.service';

/** Empties every table (except Prisma's own) so each e2e file starts from a clean database. */
export async function resetDb(prisma: PrismaService): Promise<void> {
  const rows = await prisma.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename NOT IN ('_prisma_migrations', 'spatial_ref_sys')`;
  if (!rows.length) return;
  const list = rows.map((r) => `"${r.tablename}"`).join(', ');
  // audit_logs and punches have append-only triggers (also on TRUNCATE); replica mode skips them.
  await prisma.$transaction([
    prisma.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`),
    prisma.$executeRawUnsafe(`TRUNCATE ${list} RESTART IDENTITY CASCADE`),
    // ORG-01: the default company owns everything created without a company (as after the migration)
    prisma.$executeRawUnsafe(`INSERT INTO companies (id, code, name) VALUES ('00000000-0000-0000-0000-000000000001', 'DEFAULT', 'Default company')`),
  ]);
}
