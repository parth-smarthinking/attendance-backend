import { Controller, Get, Inject } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type Redis from 'ioredis';
import { Public } from '../../common/decorators/public.decorator';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { REDIS } from '../../infra/redis/redis.module';
import { StorageService } from '../../infra/storage/storage.service';

/** BRD 7.8 GET /health: liveness of DB, Redis and MinIO. */
@ApiTags('system')
@Controller('health')
export class HealthController {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
    private readonly storage: StorageService,
  ) {}

  @Public()
  @Get()
  async check() {
    const [db, redis, minio] = await Promise.all([
      this.prisma.$queryRaw`SELECT 1`.then(() => 'up').catch(() => 'down'),
      this.redis.ping().then(() => 'up').catch(() => 'down'),
      this.storage.healthy().then((ok) => (ok ? 'up' : 'down')),
    ]);
    const status = db === 'up' && redis === 'up' && minio === 'up' ? 'ok' : 'degraded';
    return { data: { status, db, redis, minio, time: new Date().toISOString() } };
  }
}
