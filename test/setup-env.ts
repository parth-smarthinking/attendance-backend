import 'dotenv/config';

// Runs before each test file's imports, so ConfigModule sees the test values
// (it never overrides variables that are already set).
process.env.NODE_ENV = 'test';
process.env.THROTTLE_DISABLED = 'true';
process.env.SMS_PROVIDER = 'console';
if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required for e2e tests');
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
if (!process.env.TEST_REDIS_URL) throw new Error('TEST_REDIS_URL is required and must point to disposable Redis data');
process.env.REDIS_URL = process.env.TEST_REDIS_URL;
// own bucket so tests never touch real selfies
process.env.MINIO_BUCKET = process.env.MINIO_TEST_BUCKET ?? 'attendance-test';
process.env.PUSH_PROVIDER = 'console';
// [P3] a fixed test key unless one is set, and a local fake face service started by phase3.e2e-spec.ts
process.env.DATA_ENCRYPTION_KEY ||= Buffer.alloc(32, 7).toString('base64');
process.env.FACE_SERVICE_URL = process.env.TEST_FACE_SERVICE_URL ?? 'http://127.0.0.1:47123/';
process.env.FACE_SERVICE_TOKEN = 'face-test-token';
