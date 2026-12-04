import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

// 应用与测试共用的 Vite 配置（vitest/config 透传 vite 选项）
export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5173,
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    testTimeout: 20000,
  },
});
