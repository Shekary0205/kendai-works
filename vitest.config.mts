import { defineConfig } from 'vitest/config';
import path from 'path';

// 本体の vite.config.mts (Tailwind 等) は使わず、純粋なロジックのテストだけを軽く回す
export default defineConfig({
  resolve: { alias: { '@': path.resolve(__dirname, './src') } },
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
});
