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
    MSG91_OTP_VARIABLE: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_]*$/).refine((key) => key.toLowerCase() !== 'mobiles').default('otp'),
    TWILIO_ACCOUNT_SID: z.string().optional(),
    TWILIO_AUTH_TOKEN: z.string().optional(),
    TWILIO_FROM_NUMBER: z.string().optional(),

    MINIO_ENDPOINT: z.string().default('localhost'),
    MINIO_PORT: z.coerce.number().int().positive().default(9000),
    MINIO_USE_SSL: bool.default(false),
    MINIO_ACCESS_KEY: z.string().default('minioadmin'),
    MINIO_SECRET_KEY: z.string().default('minioadmin'),
    MINIO_BUCKET: z.string().default('attendance'),
    /** host[:port] browsers use to reach MinIO through nginx; presigned URLs are signed for it. Empty = MINIO_ENDPOINT:MINIO_PORT. */
    MINIO_PUBLIC_ENDPOINT: z.string().optional().transform((v) => v || undefined),
    MINIO_PUBLIC_USE_SSL: z.union([bool, z.literal("").transform(() => undefined)]).optional(),

    /** console = log the push (development), expo = Expo push service, fcm = Firebase Cloud Messaging (HTTP v1) */
    EXPO_ACCESS_TOKEN: z.string().optional().transform((v) => v || undefined),
    PUSH_PROVIDER: z.enum(['console', 'expo', 'fcm']).default('console'),
    /** fcm: path to the Firebase service-account JSON (Project settings > Service accounts). Keep it out of git. */
    FIREBASE_SERVICE_ACCOUNT_PATH: z.string().optional().transform((v) => v || undefined),

    /** [P3] base64 of 32 random bytes; encrypts webhook secrets and face embeddings (FACE-05). Required in production. */
    DATA_ENCRYPTION_KEY: z.string().optional().transform((v) => v || undefined)
      .refine((v) => v === undefined || Buffer.from(v, 'base64').length === 32, 'DATA_ENCRYPTION_KEY must be 32 bytes, base64 encoded'),
    /** [P3] base URL of the face-recognition service (FACE-02); empty = face enrolment is unavailable */
    FACE_SERVICE_URL: z.string().url().optional().or(z.literal('').transform(() => undefined)),
    FACE_SERVICE_TOKEN: z.string().optional().transform((v) => v || undefined),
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
    if (env.SMS_PROVIDER === 'msg91') {
      for (const key of ['MSG91_AUTH_KEY', 'MSG91_OTP_TEMPLATE_ID'] as const) {
        if (!env[key]?.trim()) ctx.addIssue({ code: 'custom', message: 'Required for MSG91', path: [key] });
      }
    }
    if (env.PUSH_PROVIDER === 'fcm' && !env.FIREBASE_SERVICE_ACCOUNT_PATH) {
      ctx.addIssue({ code: 'custom', message: 'Required when PUSH_PROVIDER=fcm', path: ['FIREBASE_SERVICE_ACCOUNT_PATH'] });
    }
    if (env.NODE_ENV === 'production' && !env.DATA_ENCRYPTION_KEY) {
      ctx.addIssue({ code: 'custom', message: 'DATA_ENCRYPTION_KEY is required in production', path: ['DATA_ENCRYPTION_KEY'] });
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
