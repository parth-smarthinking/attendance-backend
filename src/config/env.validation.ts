import { z } from 'zod';

/**
 * Every environment variable the app reads, validated once at boot.
 * A missing or malformed value stops the process with a clear message.
 */
const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    APP_TIMEZONE: z.string().default('Asia/Kolkata'),
    CORS_ORIGINS: z.string().default(''),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(1),

    DATABASE_URL: z.string().url(),
    REDIS_URL: z.string().url(),

    JWT_PRIVATE_KEY_PATH: z.string().optional(),
    JWT_PUBLIC_KEY_PATH: z.string().optional(),
    /** Alternative to the *_PATH vars: base64 of the PEM (handy in containers) */
    JWT_PRIVATE_KEY_B64: z.string().optional(),
    JWT_PUBLIC_KEY_B64: z.string().optional(),
    JWT_ISSUER: z.string().default('attendance-api'),
    JWT_AUDIENCE: z.string().default('attendance-clients'),
    ACCESS_TOKEN_TTL_S: z.coerce.number().int().positive().default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().positive().default(30),
    BCRYPT_COST: z.coerce.number().int().min(10).max(15).default(12),
    OTP_HMAC_SECRET: z.string().min(32),

    SMS_PROVIDER: z.enum(['console', 'msg91', 'twilio']).default('console'),
    MSG91_AUTH_KEY: z.string().optional(),
    MSG91_OTP_TEMPLATE_ID: z.string().optional(),
    TWILIO_ACCOUNT_SID: z.string().optional(),
    TWILIO_AUTH_TOKEN: z.string().optional(),
    TWILIO_FROM_NUMBER: z.string().optional(),

    MINIO_ENDPOINT: z.string().default('localhost'),
    MINIO_PORT: z.coerce.number().int().positive().default(9000),
    MINIO_USE_SSL: bool.default(false),
    MINIO_ACCESS_KEY: z.string().default('minioadmin'),
    MINIO_SECRET_KEY: z.string().default('minioadmin'),
    MINIO_BUCKET: z.string().default('attendance'),
  })
  .superRefine((env, ctx) => {
    const hasPriv = env.JWT_PRIVATE_KEY_PATH || env.JWT_PRIVATE_KEY_B64;
    const hasPub = env.JWT_PUBLIC_KEY_PATH || env.JWT_PUBLIC_KEY_B64;
    if (!hasPriv || !hasPub) {
      ctx.addIssue({
        code: 'custom',
        message: 'Set JWT_PRIVATE_KEY_PATH/JWT_PUBLIC_KEY_PATH (or the *_B64 variants)',
        path: ['JWT_PRIVATE_KEY_PATH'],
      });
    }
    if (env.NODE_ENV === 'production' && env.SMS_PROVIDER === 'console') {
      ctx.addIssue({
        code: 'custom',
        message: 'SMS_PROVIDER=console is not allowed in production',
        path: ['SMS_PROVIDER'],
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export function validateEnv(raw: Record<string, unknown>): Env {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const lines = parsed.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment configuration:\n${lines.join('\n')}`);
  }
  return parsed.data;
}
