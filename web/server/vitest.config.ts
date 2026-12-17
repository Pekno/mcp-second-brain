import { defineConfig } from 'vitest/config';

// The server's tests: plain Node, real local sockets, no network. (The app's own tests are in ../vite.config.ts.)
export default defineConfig({ test: { environment: 'node', include: ['server/**/*.test.ts'] } });
