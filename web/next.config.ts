import type { NextConfig } from 'next';
import { resolve } from 'node:path';

const config: NextConfig = {
  turbopack: { root: resolve(process.cwd()) },
  outputFileTracingRoot: resolve(process.cwd()),
  poweredByHeader: false,
  output: 'standalone',
  async rewrites() {
    return [{ source: '/api/v1/:path*', destination: (process.env.API_INTERNAL_URL || 'http://127.0.0.1:3000') + '/api/v1/:path*' }];
  },
};
export default config;
