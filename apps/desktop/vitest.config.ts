import { fileURLToPath, URL } from 'node:url';
import { defineConfig } from 'vitest/config';

// 前端只测纯函数（不依赖 DOM / Tauri），用 node 环境即可
export default defineConfig({
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  test: { environment: 'node', include: ['src/**/*.test.ts'] }
});