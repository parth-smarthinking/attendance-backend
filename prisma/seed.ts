/**
 * Idempotent seed: system settings with BRD defaults and the first SUPER_ADMIN.
 * Run with `npm run db:seed` (also run by `prisma migrate reset`).
 */
import 'dotenv/config';
import { PrismaPg } from '@prisma/adapter-pg';
import * as bcrypt from 'bcrypt';
import { PrismaClient } from '../src/generated/prisma/client';
import { SETTING_DEFAULTS } from '../src/modules/settings/settings.defaults';

const prisma = new PrismaClient({
  adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }),
});

async function main() {
  for (const [key, { value, description }] of Object.entries(SETTING_DEFAULTS)) {
    // Never overwrite a value an admin has changed; only add missing keys.
    await prisma.setting.upsert({
      where: { key },
      create: { key, value, description },
      update: { description },
    });
  }

  const email = process.env.SEED_SUPER_ADMIN_EMAIL?.toLowerCase();
  const phone = process.env.SEED_SUPER_ADMIN_PHONE;
  const password = process.env.SEED_SUPER_ADMIN_PASSWORD;
  if (email && phone && password) {
    const exists = await prisma.user.findFirst({ where: { OR: [{ email }, { phone }] } });
    if (!exists) {
      await prisma.user.create({
        data: {
          employeeCode: 'ADMIN0001',
          fullName: 'Super Admin',
          email,
          phone,
          role: 'SUPER_ADMIN',
          passwordHash: await bcrypt.hash(password, Number(process.env.BCRYPT_COST ?? 12)),
          isAttendanceTracked: false,
        },
      });
      console.log(`Created SUPER_ADMIN ${email}. Change the password after first login.`);
    }
  }
  console.log(`Seeded ${Object.keys(SETTING_DEFAULTS).length} settings.`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
