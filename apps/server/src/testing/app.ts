import { buildApp, type BuiltApp } from '../app';
import { createTestDb, type TestDb } from './pg';

export interface TestApp extends BuiltApp {
  /** 关闭应用并删除该用例独立的 schema */
  dispose(): Promise<void>;
}

/**
 * 为一个测试用例建一个完整的应用：独立 schema（空库 + 已迁移）+ 已装配的 Fastify 应用。
 * 用例之间的数据完全隔离，不需要手工清理；结束时调用 dispose()。
 */
export async function buildTestApp(opts: { attachmentsDir?: string } = {}): Promise<TestApp> {
  const t: TestDb = await createTestDb();
  const built = await buildApp(
    {
      host: '127.0.0.1',
      port: 0,
      databaseUrl: t.url,
      deviceId: 'test',
      ...(opts.attachmentsDir ? { attachmentsDir: opts.attachmentsDir } : {})
    },
    { db: t.db }
  );
  return {
    ...built,
    async dispose() {
      await built.app.close();
      await t.dispose();
    }
  };
}
