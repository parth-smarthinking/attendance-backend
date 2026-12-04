import { readFileSync } from 'node:fs';
import type { Env } from '../../config/env.validation';

/** RS256 key pair from file paths or base64 env vars (NFR-04). */
export function loadJwtKeys(env: Pick<Env, 'JWT_PRIVATE_KEY_PATH' | 'JWT_PUBLIC_KEY_PATH' | 'JWT_PRIVATE_KEY_B64' | 'JWT_PUBLIC_KEY_B64'>) {
  const read = (b64?: string, path?: string) =>
    b64 ? Buffer.from(b64, 'base64').toString('utf8') : readFileSync(path as string, 'utf8');
  return {
    privateKey: read(env.JWT_PRIVATE_KEY_B64, env.JWT_PRIVATE_KEY_PATH),
    publicKey: read(env.JWT_PUBLIC_KEY_B64, env.JWT_PUBLIC_KEY_PATH),
  };
}
