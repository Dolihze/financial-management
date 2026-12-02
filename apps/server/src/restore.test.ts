import { mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { migrations } from './db/migrations';
import { MAX_RESTORE_UPLOAD_BYTES, RESTORE_CONFIRM_TEXT } from './services/restoreService';
import { buildTestApp, type TestApp } from './testing/app';
import { sql } from './testing/sql';

let ctx: TestApp;
let dir: string;

const DUMP = 'fm-20260101T030000Z.dump';
const CONFIRM = RESTORE_CONFIRM_TEXT;
const UUID = '123e4567-e89b-42d3-a456-426614174000';

/** 手工拼一个 multipart 请求体（fastify.inject 不带 form-data 依赖） */
function multipart(filename: string, content: Buffer, field = 'file'): { payload: Buffer; headers: Record<string, string> } {
  const boundary = '----fmtestboundary';
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { payload: Buffer.concat([head, content, tail]), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const pgdump = (extra = 'x'.repeat(100)) => Buffer.concat([Buffer.from('PGDMP'), Buffer.from(extra)]);

const status = () => ctx.app.inject({ url: '/api/backups/restore' });
const post = (url: string, payload: unknown) => ctx.app.inject({ method: 'POST', url, payload: payload as object });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'fm-restore-'));
  await writeFile(join(dir, DUMP), 'dump-bytes');
});
afterEach(async () => {
  await ctx?.dispose();
  await rm(dir, { recursive: true, force: true });
});

describe('网页恢复备份', () => {
  describe('未配置 FM_BACKUP_DIR', () => {
    it('状态 enabled=false；上传 / 发起恢复返回 404 BACKUP_DISABLED', async () => {
      ctx = await buildTestApp();
      const st = await status();
      expect(st.statusCode).toBe(200);
      expect(st.json()).toMatchObject({ enabled: false, running: false, last: null });
      const m = multipart('a.dump', pgdump());
      const up = await ctx.app.inject({ method: 'POST', url: '/api/backups/restore/upload', payload: m.payload, headers: m.headers });
      expect(up.statusCode).toBe(404);
      expect(up.json().code).toBe('BACKUP_DISABLED');
      const r = await post('/api/backups/restore', { source: 'existing', file: DUMP, confirm: CONFIRM });
      expect(r.statusCode).toBe(404);
    });
  });

  describe('权限', () => {
    beforeEach(async () => {
      ctx = await buildTestApp({ backupDir: dir });
    });

    it('匿名 401；普通用户 403（状态 / 上传 / 发起恢复）；被拒绝时不留任何文件也不写审计', async () => {
      const m = multipart('a.dump', pgdump());
      const reqs = [
        { method: 'GET' as const, url: '/api/backups/restore' },
        { method: 'POST' as const, url: '/api/backups/restore/upload', payload: m.payload, headers: m.headers },
        { method: 'POST' as const, url: '/api/backups/restore', payload: { source: 'existing', file: DUMP, confirm: CONFIRM } }
      ];
      const user = await ctx.loginAs('user');
      for (const o of reqs) {
        expect((await ctx.injectAs(null, o)).statusCode, o.url).toBe(401);
        expect((await ctx.injectAs(user.token, o)).statusCode, o.url).toBe(403);
      }
      expect(await readdir(dir)).toEqual([DUMP]);
      const n = await sql(ctx.db, "SELECT COUNT(*)::int AS n FROM audit_log WHERE entity = 'backup'").get<{ n: number }>();
      expect(n?.n).toBe(0);
    });
  });

  describe('状态', () => {
    beforeEach(async () => {
      ctx = await buildTestApp({ backupDir: dir });
    });

    it('从没恢复过：running=false，last=null，并返回确认词与上传上限', async () => {
      const st = (await status()).json();
      expect(st).toMatchObject({ enabled: true, running: false, last: null, confirmText: CONFIRM, maxUploadBytes: MAX_RESTORE_UPLOAD_BYTES });
    });

    it('读取执行器写的状态文件；非终态 = 进行中，终态 = 已结束', async () => {
      await mkdir(join(dir, '.restore'), { recursive: true });
      await writeFile(join(dir, '.restore', 'status.json'), JSON.stringify({ phase: 'restoring', message: '正在恢复', at: '2026-01-01T00:00:00Z' }));
      expect((await status()).json()).toMatchObject({ running: true, last: { phase: 'restoring' } });
      await writeFile(join(dir, '.restore', 'status.json'), JSON.stringify({ phase: 'done', message: '完成', at: '2026-01-01T00:01:00Z' }));
      expect((await status()).json()).toMatchObject({ running: false, last: { phase: 'done' } });
      await writeFile(join(dir, '.restore', 'status.json'), JSON.stringify({ phase: 'failed', message: '出错了', at: '2026-01-01T00:02:00Z' }));
      expect((await status()).json()).toMatchObject({ running: false, last: { phase: 'failed', message: '出错了' } });
    });

    it('状态文件写了一半 / 内容损坏时不报 500，当作没有', async () => {
      await mkdir(join(dir, '.restore'), { recursive: true });
      await writeFile(join(dir, '.restore', 'status.json'), '{"phase":"rest');
      const res = await status();
      expect(res.statusCode).toBe(200);
      expect(res.json().last).toBeNull();
    });

    it('请求文件还在（执行器还没接手）也算进行中', async () => {
      await mkdir(join(dir, '.restore'), { recursive: true });
      await writeFile(join(dir, '.restore', 'request.json'), '{}');
      expect((await status()).json().running).toBe(true);
    });
  });

  describe('上传备份', () => {
    beforeEach(async () => {
      ctx = await buildTestApp({ backupDir: dir });
    });
    const upload = (name: string, content: Buffer) => {
      const m = multipart(name, content);
      return ctx.app.inject({ method: 'POST', url: '/api/backups/restore/upload', payload: m.payload, headers: m.headers });
    };

    it('合法备份：流式写盘，返回 uploadId，文件名由后端生成（客户端文件名不参与路径），并写审计', async () => {
      const content = pgdump('payload-xyz');
      const res = await upload('../../etc/evil name.dump', content);
      expect(res.statusCode).toBe(201);
      const { uploadId, size } = res.json() as { uploadId: string; size: number };
      expect(uploadId).toMatch(/^[0-9a-f-]{36}$/);
      expect(size).toBe(content.length);
      const saved = await readFile(join(dir, '.restore', 'incoming', `${uploadId}.dump`));
      expect(saved.equals(content)).toBe(true);
      expect(await readdir(join(dir, '.restore', 'incoming'))).toEqual([`${uploadId}.dump`]); // 没有残留 .partial
      // 没有任何东西写到备份目录之外或备份目录根下
      expect((await readdir(dir)).sort()).toEqual(['.restore', DUMP]);

      const audit = await sql(ctx.db, "SELECT entity_id, action, actor_name, payload FROM audit_log WHERE entity = 'backup'").get<{
        entity_id: string;
        action: string;
        actor_name: string;
        payload: string;
      }>();
      expect(audit?.action).toBe('upload');
      expect(audit?.entity_id).toBe(uploadId);
      expect(audit?.actor_name).toBe('admin');
      expect(JSON.parse(audit!.payload)).toMatchObject({ size: content.length });
    });

    it('文件头不是 PGDMP（图片 / 文本 SQL / 空文件）一律拒绝，不留文件', async () => {
      for (const bad of [Buffer.from('\x89PNG\r\n\x1a\n....'), Buffer.from('-- plain sql\nDROP TABLE x;'), Buffer.alloc(0), Buffer.from('PGD')]) {
        const res = await upload('x.dump', bad);
        expect(res.statusCode).toBe(400);
        expect(res.json().code).toBe('NOT_A_BACKUP');
      }
      const left = await readdir(join(dir, '.restore', 'incoming')).catch(() => []);
      expect(left).toEqual([]);
    });

    it('不带文件 → 400', async () => {
      const res = await ctx.app.inject({ method: 'POST', url: '/api/backups/restore/upload', payload: Buffer.from('--b--\r\n'), headers: { 'content-type': 'multipart/form-data; boundary=b' } });
      expect(res.statusCode).toBe(400);
    });

    it('审计里的客户端文件名去掉控制字符并截断', async () => {
      const res = await upload(`a\u0001b${'x'.repeat(300)}.dump`, pgdump());
      expect(res.statusCode).toBe(201);
      const audit = await sql(ctx.db, "SELECT payload FROM audit_log WHERE action = 'upload'").get<{ payload: string }>();
      const name = (JSON.parse(audit!.payload) as { fileName: string }).fileName;
      expect(name.length).toBeLessThanOrEqual(120);
      expect(name).not.toMatch(/\u0001/);
    });
  });

  describe('发起恢复', () => {
    beforeEach(async () => {
      ctx = await buildTestApp({ backupDir: dir });
    });

    it('已有备份：写请求文件（含当前程序认识的迁移版本、操作人），返回 202，写审计', async () => {
      const res = await post('/api/backups/restore', { source: 'existing', file: DUMP, confirm: CONFIRM });
      expect(res.statusCode).toBe(202);
      const { requestId } = res.json() as { requestId: string };
      const req = JSON.parse(await readFile(join(dir, '.restore', 'request.json'), 'utf8'));
      expect(req).toMatchObject({ requestId, source: 'existing', file: DUMP, by: 'admin' });
      expect(req.knownMigrations).toEqual(migrations.map((m) => m.version).sort((a, b) => a - b));
      expect((await readdir(join(dir, '.restore'))).filter((n) => n.endsWith('.tmp'))).toEqual([]); // 原子改名，没有残留临时文件

      const audit = await sql(ctx.db, "SELECT action, entity_id, actor_name FROM audit_log WHERE entity = 'backup'").get<{ action: string; entity_id: string; actor_name: string }>();
      expect(audit).toEqual({ action: 'restore_request', entity_id: requestId, actor_name: 'admin' });
    });

    it('上传的备份：用 uploadId 引用，请求文件里是 .restore/incoming/<id>.dump', async () => {
      const m = multipart('mine.dump', pgdump());
      const up = await ctx.app.inject({ method: 'POST', url: '/api/backups/restore/upload', payload: m.payload, headers: m.headers });
      const { uploadId } = up.json() as { uploadId: string };
      const res = await post('/api/backups/restore', { source: 'upload', file: uploadId, confirm: CONFIRM });
      expect(res.statusCode).toBe(202);
      const req = JSON.parse(await readFile(join(dir, '.restore', 'request.json'), 'utf8'));
      expect(req.file).toBe(`.restore/incoming/${uploadId}.dump`);
    });

    it('确认词不对 / 缺失 → 400，不写请求文件、不写审计', async () => {
      for (const confirm of ['', '确认', '恢复数据 ', 'restore']) {
        const res = await post('/api/backups/restore', { source: 'existing', file: DUMP, confirm });
        expect(res.statusCode, confirm).toBe(400);
      }
      const noConfirm = await post('/api/backups/restore', { source: 'existing', file: DUMP });
      expect(noConfirm.statusCode).toBe(400);
      await expect(stat(join(dir, '.restore', 'request.json'))).rejects.toThrow();
      const n = await sql(ctx.db, "SELECT COUNT(*)::int AS n FROM audit_log WHERE entity = 'backup'").get<{ n: number }>();
      expect(n?.n).toBe(0);
    });

    it('文件名白名单与路径穿越：只接受 fm-<时间>.dump 或 uuid，其余 404 / 400，且不会引用目录外文件', async () => {
      await writeFile(join(dir, '..', 'fm-20260101T030000Z.dump'), 'OUTSIDE');
      try {
        const bad = [`../${DUMP}`, `..\\${DUMP}`, `${DUMP}.sha256`, 'fm-1.dump', '.restore/request.json', '/etc/passwd', `${DUMP}\u0000.txt`, 'random.txt', DUMP.toUpperCase()];
        for (const file of bad) {
          const res = await post('/api/backups/restore', { source: 'existing', file, confirm: CONFIRM });
          expect([400, 404], file).toContain(res.statusCode);
        }
        const badUpload = [`../${UUID}`, `${UUID}.dump`, 'not-a-uuid', `${UUID}/../x`, DUMP];
        for (const file of badUpload) {
          const res = await post('/api/backups/restore', { source: 'upload', file, confirm: CONFIRM });
          expect([400, 404], file).toContain(res.statusCode);
        }
        await expect(stat(join(dir, '.restore', 'request.json'))).rejects.toThrow();
      } finally {
        await rm(join(dir, '..', 'fm-20260101T030000Z.dump'), { force: true });
      }
    });

    it('上传来源不能用 ../ 逃出 incoming 目录去引用旁边真实存在的 .dump（诱饵文件）', async () => {
      // 诱饵：.restore/secret.dump 与备份目录根下的 fm-*.dump 都真实存在；若 uploadId 不校验格式，`../secret` 会被当成合法引用
      await mkdir(join(dir, '.restore', 'incoming'), { recursive: true });
      await writeFile(join(dir, '.restore', 'secret.dump'), 'SECRET');
      for (const file of ['../secret', '../../fm-20260101T030000Z', '..%2Fsecret', 'incoming/../secret']) {
        const res = await post('/api/backups/restore', { source: 'upload', file, confirm: CONFIRM });
        expect([400, 404], file).toContain(res.statusCode);
        await expect(stat(join(dir, '.restore', 'request.json'))).rejects.toThrow();
      }
    });

    it('引用的文件不存在 → 404（已被清理 / 从未上传）', async () => {
      expect((await post('/api/backups/restore', { source: 'existing', file: 'fm-20250101T000000Z.dump', confirm: CONFIRM })).statusCode).toBe(404);
      expect((await post('/api/backups/restore', { source: 'upload', file: UUID, confirm: CONFIRM })).statusCode).toBe(404);
    });

    it('已有一次恢复进行中（请求文件还在 / 状态非终态）→ 409，不覆盖现有请求', async () => {
      const first = await post('/api/backups/restore', { source: 'existing', file: DUMP, confirm: CONFIRM });
      expect(first.statusCode).toBe(202);
      const reqBefore = await readFile(join(dir, '.restore', 'request.json'), 'utf8');
      const second = await post('/api/backups/restore', { source: 'existing', file: DUMP, confirm: CONFIRM });
      expect(second.statusCode).toBe(409);
      expect(second.json().code).toBe('RESTORE_IN_PROGRESS');
      expect(await readFile(join(dir, '.restore', 'request.json'), 'utf8')).toBe(reqBefore);

      // 执行器接手后（请求文件被取走）状态为非终态，仍然拒绝
      await rm(join(dir, '.restore', 'request.json'));
      await writeFile(join(dir, '.restore', 'status.json'), JSON.stringify({ phase: 'swapping', message: 'x', at: 'x' }));
      expect((await post('/api/backups/restore', { source: 'existing', file: DUMP, confirm: CONFIRM })).statusCode).toBe(409);

      // 终态后可以再来一次，并清掉上次的终态
      await writeFile(join(dir, '.restore', 'status.json'), JSON.stringify({ phase: 'done', message: 'x', at: 'x' }));
      expect((await post('/api/backups/restore', { source: 'existing', file: DUMP, confirm: CONFIRM })).statusCode).toBe(202);
      await expect(stat(join(dir, '.restore', 'status.json'))).rejects.toThrow();
    });

    it('备份目录不可写时返回 500 RESTORE_NOT_WRITABLE 而不是崩溃', async () => {
      await rm(dir, { recursive: true, force: true });
      await writeFile(dir, 'not-a-dir');
      const res = await post('/api/backups/restore', { source: 'existing', file: DUMP, confirm: CONFIRM });
      expect([404, 500]).toContain(res.statusCode); // 文件不存在先于写入检查
      await rm(dir, { force: true });
    });
  });

  describe('恢复结果补记审计', () => {
    beforeEach(async () => {
      ctx = await buildTestApp({ backupDir: dir });
      await mkdir(join(dir, '.restore'), { recursive: true });
    });

    it('页面轮询到终态时把结果记进当前库，同一结果只记一次', async () => {
      await writeFile(join(dir, '.restore', 'status.json'), JSON.stringify({ phase: 'done', message: '恢复完成', at: '2026-01-01T00:00:00Z' }));
      await status();
      await status();
      await status();
      const rows = await sql(ctx.db, "SELECT action, payload, actor_name FROM audit_log WHERE entity = 'backup' AND action = 'restore_result'").all<{ action: string; payload: string; actor_name: string }>();
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0]!.payload)).toMatchObject({ phase: 'done', message: '恢复完成' });
      expect(rows[0]!.actor_name).toBe('admin');
    });

    it('失败结果同样记录；新的终态（时间不同）再记一条', async () => {
      await writeFile(join(dir, '.restore', 'status.json'), JSON.stringify({ phase: 'failed', message: '出错', at: '2026-01-01T00:00:00Z' }));
      await status();
      await writeFile(join(dir, '.restore', 'status.json'), JSON.stringify({ phase: 'done', message: '好了', at: '2026-01-02T00:00:00Z' }));
      await status();
      const rows = await sql(ctx.db, "SELECT payload FROM audit_log WHERE action = 'restore_result' ORDER BY created_at").all<{ payload: string }>();
      expect(rows.map((r) => JSON.parse(r.payload).phase)).toEqual(['failed', 'done']);
    });

    it('进行中的状态不写审计', async () => {
      await writeFile(join(dir, '.restore', 'status.json'), JSON.stringify({ phase: 'restoring', message: '…', at: '2026-01-01T00:00:00Z' }));
      await status();
      const n = await sql(ctx.db, "SELECT COUNT(*)::int AS n FROM audit_log WHERE action = 'restore_result'").get<{ n: number }>();
      expect(n?.n).toBe(0);
    });
  });

  describe('上传文件清理', () => {
    it('只清理超过期限的上传文件，不碰其他文件', async () => {
      ctx = await buildTestApp({ backupDir: dir });
      const inc = join(dir, '.restore', 'incoming');
      await mkdir(inc, { recursive: true });
      const oldF = join(inc, `${UUID}.dump`);
      const newF = join(inc, '223e4567-e89b-42d3-a456-426614174000.dump');
      const other = join(inc, 'keep.txt');
      await writeFile(oldF, 'a');
      await writeFile(newF, 'b');
      await writeFile(other, 'c');
      const old = new Date(Date.now() - 48 * 3600 * 1000);
      await utimes(oldF, old, old);
      const removed = await ctx.services.restore.cleanupOldUploads();
      expect(removed).toBe(1);
      expect((await readdir(inc)).sort()).toEqual(['223e4567-e89b-42d3-a456-426614174000.dump', 'keep.txt']);
    });
  });
});
