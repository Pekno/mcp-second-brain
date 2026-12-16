import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { mockApi } from './dev/mock-api.ts';

export default defineConfig({
  base: '/ui/',
  plugins: [react(), tailwindcss(), ...(process.env.VITEST ? [] : [mockApi()])],
  build: { outDir: 'dist', assetsDir: 'assets' },
  test: { environment: 'jsdom', include: ['src/**/*.test.{ts,tsx}'], setupFiles: ['src/test/setup.ts'] },
});
