import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { SETTING_DEFAULTS, SettingKey, SettingValue } from './settings.defaults';

const CACHE_TTL_MS = 30_000;

/**
 * Typed read access to system settings with a short in-process cache.
 * Writes (PATCH /settings, Super Admin) come with the settings API later and
 * must call `invalidate()`.
 */
@Injectable()
export class SettingsService {
  private cache: { at: number; values: Map<string, unknown> } | null = null;

  constructor(private readonly prisma: PrismaService) {}

  async get<K extends SettingKey>(key: K): Promise<SettingValue<K>> {
    const values = await this.load();
    return (values.has(key) ? values.get(key) : SETTING_DEFAULTS[key].value) as SettingValue<K>;
  }

  invalidate(): void {
    this.cache = null;
  }

  private async load(): Promise<Map<string, unknown>> {
    if (this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) return this.cache.values;
    const rows = await this.prisma.setting.findMany({ select: { key: true, value: true } });
    const values = new Map(rows.map((r) => [r.key, r.value as unknown]));
    this.cache = { at: Date.now(), values };
    return values;
  }
}
