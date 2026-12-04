import 'dotenv/config';

// Runs before each test file's imports, so ConfigModule sees the test values
// (it never overrides variables that are already set).
process.env.NODE_ENV = 'test';
process.env.THROTTLE_DISABLED = 'true';
process.env.SMS_PROVIDER = 'console';
if (!process.env.TEST_DATABASE_URL) throw new Error('TEST_DATABASE_URL is required for e2e tests');
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
