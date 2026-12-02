import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildTestApp, type TestApp } from './testing/app';
import { sql } from './testing/sql';

let ctx: TestApp;
let dir: string;

const DB_1 = 'fm-20260101T030000Z.dump';
const DB_2 = 'fm-20260102T030000Z.dump';
const ATT_1 = 'fm-attachments-20260102T030000Z.tar.gz';

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fm-backups-'));
});

afterEach(async () => {
  await ctx?.dispose();
  await rm(dir, { recursive: true, force: true });
});

const anon = (o: Parameters<TestApp['injectAs']>[1]) => ctx.injectAs(null, o);

describe('管理员数据库备份：列表 / 下载 / 请求立即备份', () => {
  describe('未配置 FM_BACKUP_DIR', () => {
    it('列表返回 enabled=false，下载与请求立即备份返回 404 BACKUP_DISABLED', async () => {
      ctx = await buildTestApp();
      const list = await ctx.app.inject({ url: '/api/backups' });
      expect(list.statusCode).toBe(200);
      expect(list.json()).toEqual({ enabled: false, files: [] });

      const dl = await ctx.app.inject({ url: `/api/backups/${DB_1}/file` });
      expect(dl.statusCode).toBe(404);
      expect(dl.json().code).toBe('BACKUP_DISABLED');

      const run = await ctx.app.inject({ method: 'POST', url: '/api/backups/run' });
      expect(run.statusCode).toBe(404);
      expect(run.json().code).toBe('BACKUP_DISABLED');
    });
  });

  describe('权限', () => {
    beforeEach(async () => {
      ctx = await buildTestApp({ backupDir: dir });
      await writeFile(join(dir, DB_1), 'backup-data');
    });

    it('匿名 401；普通用户 403（列表 / 下载 / 请求立即备份）', async () => {
      for (const o of [
        { method: 'GET' as const, url: '/api/backups' },
        { method: 'GET' as const, url: `/api/backups/${DB_1}/file` },
        { method: 'POST' as const, url: '/api/backups/run' }
      ]) {
        expect((await anon(o)).statusCode).toBe(401);
        const user = await ctx.loginAs('user');
        expect((await ctx.injectAs(user.token, o)).statusCode).toBe(403);
      }
    });

    it('被拒绝的请求不会产生审计，也不会写出请求文件', async () => {
      const user = await ctx.loginAs('user');
      await ctx.injectAs(user.token, { method: 'POST', url: '/api/backups/run' });
      await ctx.injectAs(user.token, { url: `/api/backups/${DB_1}/file` });
      const n = await sql(ctx.db, "SELECT COUNT(*)::int AS n FROM audit_log WHERE entity = 'backup'").get<{ n: number }>();
      expect(n?.n).toBe(0);
      expect(await readdir(dir)).toEqual([DB_1]);
    });

    it('管理员可以访问', async () => {
      const admin = await ctx.loginAs('admin', 'admin2');
      expect((await ctx.injectAs(admin.token, { url: '/api/backups' })).statusCode).toBe(200);
    });
  });

  describe('列表', () => {
    beforeEach(async () => {
      ctx = await buildTestApp({ backupDir: dir });
    });

    it('目录还不存在（备份容器没产出过文件）时返回空列表', async () => {
      await rm(dir, { recursive: true, force: true });
      const res = await ctx.app.inject({ url: '/api/backups' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ enabled: true, files: [] });
    });

    it('只列出数据库备份与附件备份，最新在前；忽略 .partial / .sha256 / 请求目录 / 其他文件', async () => {
      await writeFile(join(dir, DB_1), 'a');
      await writeFile(join(dir, DB_2), 'bb');
      await writeFile(join(dir, ATT_1), 'ccc');
      await writeFile(join(dir, `${DB_2}.sha256`), 'x');
      await writeFile(join(dir, `fm-20260103T030000Z.dump.partial`), 'x');
      await writeFile(join(dir, 'random.txt'), 'x');
      await writeFile(join(dir, 'fm-20260101.dump'), 'x'); // 时间格式不对
      await mkdir(join(dir, '.requests'));
      await writeFile(join(dir, '.requests', 'abc.req'), '');
      await mkdir(join(dir, 'fm-20260105T030000Z.dump')); // 同名目录不是文件

      const res = await ctx.app.inject({ url: '/api/backups' });
      const body = res.json() as { enabled: boolean; files: { name: string; kind: string; size: number; createdAt: string }[] };
      expect(body.enabled).toBe(true);
      expect(body.files.map((f) => f.name)).toEqual([DB_2, ATT_1, DB_1]);
      expect(body.files.map((f) => f.kind)).toEqual(['database', 'attachments', 'database']);
      expect(body.files.map((f) => f.size)).toEqual([2, 3, 1]);
      expect(() => new Date(body.files[0]!.createdAt).toISOString()).not.toThrow();
    });

    it('createdAt 取文件修改时间', async () => {
      await writeFile(join(dir, DB_1), 'a');
      const t = new Date('2026-01-01T03:00:07.000Z');
      await utimes(join(dir, DB_1), t, t);
      const res = await ctx.app.inject({ url: '/api/backups' });
      expect(res.json().files[0].createdAt).toBe('2026-01-01T03:00:07.000Z');
    });
  });

  describe('下载', () => {
    beforeEach(async () => {
      ctx = await buildTestApp({ backupDir: dir });
      await writeFile(join(dir, DB_1), 'PGDMP-binary-content');
    });

    it('返回文件内容与安全响应头，并写审计（含操作人）', async () => {
      const res = await ctx.app.inject({ url: `/api/backups/${DB_1}/file` });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe('PGDMP-binary-content');
      expect(res.headers['content-type']).toBe('application/octet-stream');
      expect(res.headers['content-length']).toBe(String('PGDMP-binary-content'.length));
      expect(res.headers['content-disposition']).toContain(`attachment; filename*=UTF-8''${DB_1}`);
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('no-store');

      const audit = await sql(ctx.db, "SELECT entity_id, action, actor_name, payload FROM audit_log WHERE entity = 'backup'").get<{
        entity_id: string;
        action: string;
        actor_name: string;
        payload: string;
      }>();
      expect(audit?.entity_id).toBe(DB_1);
      expect(audit?.action).toBe('download');
      expect(audit?.actor_name).toBe('admin');
      expect(JSON.parse(audit!.payload)).toEqual({ kind: 'database', size: 'PGDMP-binary-content'.length });
    });

    it('附件备份同样可下载', async () => {
      await writeFile(join(dir, ATT_1), 'tar-bytes');
      const res = await ctx.app.inject({ url: `/api/backups/${ATT_1}/file` });
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe('tar-bytes');
    });

    it('文件不存在 404，不写审计', async () => {
      const res = await ctx.app.inject({ url: `/api/backups/${DB_2}/file` });
      expect(res.statusCode).toBe(404);
      const n = await sql(ctx.db, "SELECT COUNT(*)::int AS n FROM audit_log WHERE entity = 'backup'").get<{ n: number }>();
      expect(n?.n).toBe(0);
    });

    it('文件名不在白名单：校验和、partial、请求文件、任意文件都读不到（一律 404）', async () => {
      await writeFile(join(dir, `${DB_1}.sha256`), 'secret');
      await writeFile(join(dir, 'fm-20260103T030000Z.dump.partial'), 'secret');
      await mkdir(join(dir, '.requests'));
      await writeFile(join(dir, '.requests', 'x.req'), '');
      for (const name of [`${DB_1}.sha256`, 'fm-20260103T030000Z.dump.partial', '.requests', 'random.txt', 'fm-1.dump', DB_1.toUpperCase()]) {
        const res = await ctx.app.inject({ url: `/api/backups/${encodeURIComponent(name)}/file` });
        expect(res.statusCode, name).toBe(404);
      }
    });

    it('路径穿越被拒绝：../、编码的 ../、绝对路径、反斜杠、空字节都读不到备份目录外的文件', async () => {
      // 在备份目录的上一级放一个「像备份」的文件：如果能穿越出去就会读到它
      const outside = join(dir, '..', DB_1);
      await writeFile(outside, 'OUTSIDE-SECRET');
      try {
        const attempts = [
          `../${DB_1}`,
          `..%2F${DB_1}`,
          `%2e%2e%2f${DB_1}`,
          `..%5C${DB_1}`,
          `%2Fetc%2Fpasswd`,
          `${DB_1}%00.txt`,
          `sub%2F${DB_1}`
        ];
        for (const a of attempts) {
          const res = await ctx.app.inject({ url: `/api/backups/${a}/file` });
          expect(res.body, a).not.toContain('OUTSIDE-SECRET');
          expect([400, 404], a).toContain(res.statusCode);
        }
      } finally {
        await rm(outside, { force: true });
      }
    });
  });

  describe('请求立即备份', () => {
    beforeEach(async () => {
      ctx = await buildTestApp({ backupDir: dir });
    });

    it('返回 202 与 requestId，在 .requests 下写一个空文件，并写审计', async () => {
      const res = await ctx.app.inject({ method: 'POST', url: '/api/backups/run' });
      expect(res.statusCode).toBe(202);
      const { requestId } = res.json() as { requestId: string };
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/);

      expect(await readdir(join(dir, '.requests'))).toEqual([`${requestId}.req`]);

      const audit = await sql(ctx.db, "SELECT entity_id, action, actor_name FROM audit_log WHERE entity = 'backup'").get<{
        entity_id: string;
        action: string;
        actor_name: string;
      }>();
      expect(audit).toEqual({ entity_id: requestId, action: 'request', actor_name: 'admin' });
    });

    it('每次请求各写一个文件，请求文件不会出现在备份列表里', async () => {
      await ctx.app.inject({ method: 'POST', url: '/api/backups/run' });
      await ctx.app.inject({ method: 'POST', url: '/api/backups/run' });
      expect(await readdir(join(dir, '.requests'))).toHaveLength(2);
      const list = await ctx.app.inject({ url: '/api/backups' });
      expect(list.json().files).toEqual([]);
    });

    it('备份目录不存在时会自动创建（backup 容器尚未创建过它）', async () => {
      await rm(dir, { recursive: true, force: true });
      const res = await ctx.app.inject({ method: 'POST', url: '/api/backups/run' });
      expect(res.statusCode).toBe(202);
      expect(await readdir(join(dir, '.requests'))).toHaveLength(1);
    });

    it('备份目录是普通文件（无法创建子目录）时返回 500 而不是崩溃', async () => {
      await rm(dir, { recursive: true, force: true });
      await writeFile(dir, 'not-a-dir');
      const res = await ctx.app.inject({ method: 'POST', url: '/api/backups/run' });
      expect(res.statusCode).toBe(500);
      await rm(dir, { force: true });
    });
  });
});
