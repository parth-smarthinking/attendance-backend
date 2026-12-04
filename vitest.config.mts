import swc from 'unplugin-swc';
import { defineConfig } from 'vitest/config';

// NestJS 12 ships as ESM only, so tests run on Vitest. SWC compiles the
// decorators with emitDecoratorMetadata, which Nest's DI needs.
export default defineConfig({
  plugins: [swc.vite({ module: { type: 'es6' } })],
  test: {
    environment: 'node',
    include: ['src/**/*.spec.ts'],
  },
});
