import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 整个测试运行只启动一次嵌入式 PostgreSQL，所有测试文件共享（每个用例各用独立 schema 隔离）
    globalSetup: ['./src/testing/globalSetup.ts'],
    // 启动 PG、建 schema 跑迁移都比纯内存库慢：放宽超时
    testTimeout: 30_000,
    hookTimeout: 120_000
  }
});
