import { execSync } from 'node:child_process';
import { Client } from 'pg';
import 'dotenv/config';

/**
 * Recreates the test database from migrations before the e2e run.
 * Requires TEST_DATABASE_URL (a database you can drop) and TEST_REDIS_URL (a database you can flush).
 */
export default async function globalSetup() {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('Set TEST_DATABASE_URL for e2e tests (it will be dropped and recreated)');
  const redis = process.env.TEST_REDIS_URL;
  if (!redis) throw new Error('Set TEST_REDIS_URL to a disposable Redis database');
  if (sameDatabase(url, process.env.DATABASE_URL, '5432') || sameDatabase(redis, process.env.REDIS_URL, '6379')) {
    throw new Error('Use database and Redis URLs separate from application data');
  }
  const dbName = new URL(url).pathname.slice(1);
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(dbName) || ['postgres', 'template0', 'template1'].includes(dbName)) {
    throw new Error('Use a disposable database with a valid PostgreSQL identifier');
  }
  const admin = new URL(url);
  admin.pathname = '/postgres';

  const client = new Client({ connectionString: admin.toString() });
  await client.connect();
  await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  await client.query(`CREATE DATABASE "${dbName}"`);
  await client.end();

  execSync('npx prisma migrate deploy', {
    stdio: 'ignore',
    env: { ...process.env, DATABASE_URL: url },
  });
}

function sameDatabase(testUrl: string, appUrl: string | undefined, defaultPort: string): boolean {
  if (!appUrl) return false;
  const normalize = (url: string) => {
    const { hostname, port, pathname } = new URL(url);
    return [hostname === 'localhost' || hostname === '[::1]' ? '127.0.0.1' : hostname, port || defaultPort, pathname === '/' || !pathname ? '/0' : pathname].join(':');
  };
  return normalize(testUrl) === normalize(appUrl);
}
