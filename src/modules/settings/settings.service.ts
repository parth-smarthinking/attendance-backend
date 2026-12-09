import { Injectable } from '@nestjs/common';
import { Prisma } from '../../generated/prisma/client';
import { AppException } from '../../common/errors/app.exception';
import type { AuthUser } from '../../common/types/auth-user';
import type { RequestMeta } from '../../common/utils/request';
import { PrismaService } from '../../infra/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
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

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async get<K extends SettingKey>(key: K): Promise<SettingValue<K>> {
    const values = await this.load();
    return (values.has(key) ? values.get(key) : SETTING_DEFAULTS[key].value) as SettingValue<K>;
  }

  async requireAppVersion(version?: string | null): Promise<void> {
    if (!version) return;
    const minimum = await this.get('min_app_version');
    const client = version.split('.').map(Number);
    const required = minimum.split('.').map(Number);
    const difference = required.map((n, i) => (client[i] ?? 0) - n).find((n) => n !== 0) ?? 0;
    if (!/^\d+\.\d+\.\d+$/.test(version) || difference < 0) {
      throw new AppException('APP_UPDATE_REQUIRED', 'Install the latest attendance app to continue', { min_app_version: minimum });
    }
  }

  invalidate(): void {
    this.cache = null;
  }

  /** GET /settings: every key with its current value, default and description (W16). */
  async listAll() {
    const rows = await this.prisma.setting.findMany({ include: { updater: { select: { id: true, fullName: true } } } });
    const byKey = new Map(rows.map((r) => [r.key, r]));
    return (Object.keys(SETTING_DEFAULTS) as SettingKey[]).map((key) => {
      const row = byKey.get(key);
      return {
        key,
        value: row ? row.value : SETTING_DEFAULTS[key].value,
        default: SETTING_DEFAULTS[key].value,
        description: SETTING_DEFAULTS[key].description,
        updated_at: row?.updatedAt ?? null,
        updated_by: row?.updater ? { id: row.updater.id, full_name: row.updater.fullName } : null,
      };
    });
  }

  /** PATCH /settings: validates each value against the type of its default, audits before/after. */
  async update(body: Record<string, unknown>, actor: AuthUser, meta: RequestMeta) {
    const keys = Object.keys(body ?? {});
    if (keys.length === 0) throw new AppException('VALIDATION_ERROR', 'Send at least one setting', { fields: [] });
    const problems: { field: string; message: string }[] = [];
    for (const key of keys) {
      const msg = validateSetting(key, body[key]);
      if (msg) problems.push({ field: key, message: msg });
    }
    if (problems.length) throw new AppException('VALIDATION_ERROR', 'Some settings are invalid', { fields: problems });

    const before = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, await this.get(k as SettingKey)])));
    await this.prisma.$transaction(async (tx) => {
      for (const key of keys) {
        await tx.setting.upsert({
          where: { key },
          create: { key, value: body[key] as Prisma.InputJsonValue, description: SETTING_DEFAULTS[key as SettingKey].description, updatedBy: actor.id },
          update: { value: body[key] as Prisma.InputJsonValue, updatedBy: actor.id },
        });
      }
      await this.audit.log({ actorId: actor.id, actorRole: actor.role, action: 'UPDATE_SETTINGS', entityType: 'settings', before, after: Object.fromEntries(keys.map((k) => [k, body[k]])), meta }, tx);
    });
    this.invalidate();
    return this.listAll();
  }

  private async load(): Promise<Map<string, unknown>> {
    if (this.cache && Date.now() - this.cache.at < CACHE_TTL_MS) return this.cache.values;
    const rows = await this.prisma.setting.findMany({ select: { key: true, value: true } });
    const values = new Map(rows.map((r) => [r.key, r.value as unknown]));
    this.cache = { at: Date.now(), values };
    return values;
  }
}

const RANGES: Partial<Record<SettingKey, [number, number]>> = {
  max_accuracy_m: [1, 1000], max_location_age_s: [1, 600], default_radius_m: [20, 2000], early_checkin_min: [0, 720],
  auto_checkout_after_min: [0, 1440], phone_time_diff_flag_min: [1, 1440], selfie_retention_days: [1, 3650],
  otp_expiry_s: [60, 1800], otp_max_attempts: [1, 10], regularization_window_days: [1, 60], regularization_per_month: [0, 31],
  overtime_min_threshold: [0, 600], ping_interval_min: [1, 120], outside_tolerance_min: [1, 240], offline_punch_max_age_h: [1, 72],
  repeated_blocks_threshold: [1, 100], face_match_threshold: [0, 1], face_suspicious_below: [0, 1], face_liveness_min: [0, 1],
};

/** Returns an error message, or null when `value` is acceptable for `key`. */
export function validateSetting(key: string, value: unknown): string | null {
  if (!(key in SETTING_DEFAULTS)) return 'Unknown setting';
  const def = SETTING_DEFAULTS[key as SettingKey].value;
  if (typeof def === 'boolean') return typeof value === 'boolean' ? null : 'Must be true or false';
  if (typeof def === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return 'Must be a number';
    const [min, max] = RANGES[key as SettingKey] ?? [0, Number.MAX_SAFE_INTEGER];
    if (value < min || value > max) return `Must be between ${min} and ${max}`;
    const integer = !['face_match_threshold', 'face_suspicious_below', 'face_liveness_min'].includes(key);
    return integer && !Number.isInteger(value) ? 'Must be a whole number' : null;
  }
  if (key === 'privacy_policy_url') {
    if (value === '') return null;
    if (typeof value !== 'string' || !URL.canParse(value) || new URL(value).protocol !== 'https:') return 'Must be an HTTPS URL';
    return null;
  }
  if (typeof value !== 'string' || !value.trim()) return 'Must be a non-empty text';
  if (key === 'timezone') {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
    } catch {
      return 'Must be a valid IANA timezone, e.g. Asia/Kolkata';
    }
  }
  if (key === 'min_app_version' && !/^\d+\.\d+\.\d+$/.test(value)) return 'Must look like 1.2.3';
  return null;
}
