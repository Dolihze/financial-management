import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Actor } from '../auth/actor';
import type { Db } from '../db/database';
import { migrations } from '../db/migrations';
import { AppError, newId } from '../utils';
import { writeAudit } from './audit';

/** 恢复专用子目录（相对备份目录）。由 backup 容器创建并开放写权限；后端只在这里写「上传的备份」和「恢复请求」 */
export const RESTORE_DIR = '.restore';
const INCOMING_DIR = 'incoming';
const REQUEST_FILE = 'request.json';
const STATUS_FILE = 'status.json';

/** 服务器上已有的数据库备份（pg_backup.sh 产出）与恢复前的还原点同名格式 */
const DB_BACKUP_RE = /^fm-\d{8}T\d{6}Z\.dump$/;
/** 上传来的备份在服务器上的名字：后端生成的 uuid，客户端文件名永远不会成为路径 */
const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** pg_dump 自定义格式的魔数：文件开头必须是 "PGDMP"。上传时先看这 5 个字节，挡掉明显不是备份的文件 */
const PGDMP_MAGIC = Buffer.from('PGDMP');

/**
 * 上传备份的大小上限。备份是压缩的 pg_dump（当前约几十 KB），200MB 已是数千倍余量；放宽过头会让磁盘被撑满。
 * 还要能在一个请求超时（后端 130s / nginx 120s，全局设置不能按路径放宽，见 hardening.ts）内传完：
 * 200MB 需要持续约 1.7MB/s。更大或更慢的备份请在服务器上用命令恢复（见部署手册）。
 */
export const MAX_RESTORE_UPLOAD_BYTES = 200 * 1024 * 1024;

/** 页面上必须原样输入的确认词。故意不是「确认」「OK」这种能随手点掉的 */
export const RESTORE_CONFIRM_TEXT = '恢复数据';

export type RestorePhase = 'queued' | 'validating' | 'snapshotting' | 'restoring' | 'verifying' | 'swapping' | 'done' | 'failed';

export interface RestoreStatus {
  /** 是否启用（配置了备份目录） */
  enabled: boolean;
  /** 当前是否有一次恢复在进行 / 排队（请求文件还在，或状态不是终态） */
  running: boolean;
  /** 最近一次恢复的状态；从没恢复过为 null */
  last: { phase: RestorePhase; message: string; at: string } | null;
}

export interface RestoreRequestBody {
  source: 'existing' | 'upload';
  /** existing = 备份文件名（fm-<时间>.dump）；upload = 上传时返回的 uploadId */
  file: string;
  /** 页面上输入的确认词，必须等于 RESTORE_CONFIRM_TEXT */
  confirm: string;
}

const TERMINAL: RestorePhase[] = ['done', 'failed'];

/**
 * 网页「恢复备份」：只负责校验、接收上传、写恢复请求、读恢复进度。
 * 真正的恢复由 backup 容器里的 `deploy/backup/restore_worker.sh` 完成（换库而非覆盖，先做还原点，失败回滚），
 * 后端镜像是纯 JS、没有 pg_restore，也不应该在 Web 进程里做这种重活。
 *
 * 安全约定：
 * - 请求里只能引用白名单文件名（已有备份）或后端自己生成的 uuid（上传的备份），任何路径成分都拒绝；
 * - 必须带确认词；
 * - 同一时间只允许一次恢复（请求文件存在 / 状态未到终态时拒绝新请求）；
 * - 后端对备份目录只写 `.restore/` 下的东西，从不修改或删除备份文件本身。
 */
export class RestoreService {
  constructor(
    private readonly db: Db,
    private readonly dir: string | undefined
  ) {}

  private requireDir(): string {
    if (!this.dir) throw new AppError('未启用备份功能（服务器没有配置 FM_BACKUP_DIR）', 404, 'BACKUP_DISABLED');
    return this.dir;
  }
  private restoreDir(): string {
    return join(this.requireDir(), RESTORE_DIR);
  }

  /** 当前程序认识的迁移版本：交给执行器，恢复出来的库里有不认识的版本就拒绝换库 */
  static knownMigrations(): number[] {
    return migrations.map((m) => m.version).sort((a, b) => a - b);
  }

  private async readJson<T>(file: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as T;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      return null; // 读到写了一半 / 损坏的文件：当作没有，下一次轮询会读到完整的
    }
  }

  async status(): Promise<RestoreStatus> {
    if (!this.dir) return { enabled: false, running: false, last: null };
    const rd = this.restoreDir();
    const last = await this.readJson<{ phase: RestorePhase; message: string; at: string }>(join(rd, STATUS_FILE));
    const pending = (await this.readJson<unknown>(join(rd, REQUEST_FILE))) !== null;
    const running = pending || (last !== null && !TERMINAL.includes(last.phase));
    return { enabled: true, running, last };
  }

  /**
   * 接收上传的备份文件，流式写盘（不进内存），先写 .partial 再原子改名。
   * 返回 uploadId，后续用它发起恢复。文件名由后端生成，客户端文件名只用于审计。
   */
  async receiveUpload(actor: Actor, originalName: string, stream: Readable, isTruncated: () => boolean): Promise<{ uploadId: string; size: number }> {
    const rd = this.restoreDir();
    const incoming = join(rd, INCOMING_DIR);
    try {
      await mkdir(incoming, { recursive: true });
    } catch (e) {
      throw this.notWritable(e);
    }
    const uploadId = newId();
    const final = join(incoming, `${uploadId}.dump`);
    const partial = `${final}.partial`;
    try {
      await pipeline(stream, createWriteStream(partial, { flags: 'wx', mode: 0o644 }));
    } catch (e) {
      await rm(partial, { force: true });
      throw this.notWritable(e);
    }
    if (isTruncated()) {
      await rm(partial, { force: true });
      throw new AppError(`备份文件过大，不能超过 ${MAX_RESTORE_UPLOAD_BYTES / 1024 / 1024} MB`, 413, 'FILE_TOO_LARGE');
    }
    // 魔数校验：pg_dump 自定义格式一定以 PGDMP 开头；挡掉图片、文档、纯文本 SQL 等
    const head = await readHead(partial, PGDMP_MAGIC.length);
    if (!head.equals(PGDMP_MAGIC)) {
      await rm(partial, { force: true });
      throw new AppError('这不是系统生成的备份文件（.dump）。请上传从「数据库备份」页面下载的 fm-xxxx.dump', 400, 'NOT_A_BACKUP');
    }
    await rename(partial, final);
    const size = (await stat(final)).size;
    await writeAudit(this.db, actor, 'backup', uploadId, 'upload', { fileName: safeLabel(originalName), size });
    return { uploadId, size };
  }

  /** 发起一次恢复：校验参数与确认词，写请求文件，备份容器 2 秒内接手 */
  async requestRestore(actor: Actor, body: RestoreRequestBody): Promise<{ requestId: string }> {
    const dir = this.requireDir();
    if (body.confirm !== RESTORE_CONFIRM_TEXT) {
      throw new AppError(`请输入「${RESTORE_CONFIRM_TEXT}」以确认`, 400, 'CONFIRM_MISMATCH');
    }
    // 引用的文件必须是白名单格式，且确实存在
    let relPath: string;
    if (body.source === 'existing') {
      if (!DB_BACKUP_RE.test(body.file)) throw new AppError('备份文件不存在', 404, 'NOT_FOUND');
      relPath = body.file;
    } else {
      if (!UPLOAD_ID_RE.test(body.file)) throw new AppError('上传的备份不存在，请重新上传', 404, 'NOT_FOUND');
      relPath = join(RESTORE_DIR, INCOMING_DIR, `${body.file}.dump`);
    }
    try {
      const st = await stat(join(dir, relPath));
      if (!st.isFile()) throw new Error('not a file');
    } catch {
      throw new AppError('备份文件不存在（可能已被清理），请刷新后重试', 404, 'NOT_FOUND');
    }

    // 同一时间只允许一次恢复
    const cur = await this.status();
    if (cur.running) throw new AppError('已有一次恢复正在进行，请等它结束', 409, 'RESTORE_IN_PROGRESS');

    const rd = this.restoreDir();
    const requestId = newId();
    const payload = { requestId, source: body.source, file: relPath.replace(/\\/g, '/'), knownMigrations: RestoreService.knownMigrations(), by: actor.name, at: new Date().toISOString() };
    try {
      await mkdir(rd, { recursive: true });
      // 清掉上一次的终态，让页面立刻显示「排队中」而不是上一次的结果
      await rm(join(rd, STATUS_FILE), { force: true });
      await writeFile(join(rd, `${REQUEST_FILE}.tmp`), JSON.stringify(payload), { flag: 'w' });
      await rename(join(rd, `${REQUEST_FILE}.tmp`), join(rd, REQUEST_FILE));
    } catch (e) {
      throw this.notWritable(e);
    }
    // 审计写在「当前库」里：恢复成功后当前库会被换成备份，这条审计会随旧库一起保存在 fm_old_<时间>；
    // 恢复结果由执行器的状态文件展示，并在下一次页面访问时由 recordOutcome 补记到新库
    await writeAudit(this.db, actor, 'backup', requestId, 'restore_request', { source: body.source, file: relPath.replace(/\\/g, '/') });
    return { requestId };
  }

  /**
   * 恢复终态的审计补记：恢复成功后「当前库」已经是备份时的库，请求时写的审计不在里面。
   * 页面轮询到终态时调用一次，把「谁发起、结果如何」补记进当前库（用状态文件里的 requestId 去重）。
   */
  async recordOutcome(actor: Actor): Promise<void> {
    if (!this.dir) return;
    const st = await this.status();
    if (!st.last || !TERMINAL.includes(st.last.phase)) return;
    const marker = `outcome:${st.last.at}`;
    const exists = await this.db.get<{ n: number }>("SELECT COUNT(*)::int AS n FROM audit_log WHERE entity = 'backup' AND entity_id = ? AND action = 'restore_result'", marker);
    if (exists && exists.n > 0) return;
    await writeAudit(this.db, actor, 'backup', marker, 'restore_result', { phase: st.last.phase, message: st.last.message });
  }

  /** 清理超过一天、没被用来恢复的上传文件（避免被反复上传撑满磁盘）。尽力而为 */
  async cleanupOldUploads(maxAgeMs = 24 * 3600 * 1000): Promise<number> {
    if (!this.dir) return 0;
    const incoming = join(this.restoreDir(), INCOMING_DIR);
    let names: string[];
    try {
      names = await readdir(incoming);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const n of names) {
      if (!/^[0-9a-f-]{36}\.dump(\.partial)?$/.test(n)) continue;
      try {
        const st = await stat(join(incoming, n));
        if (Date.now() - st.mtimeMs > maxAgeMs) {
          await unlink(join(incoming, n));
          removed++;
        }
      } catch {
        /* 被别人删了：忽略 */
      }
    }
    return removed;
  }

  private notWritable(e: unknown): Error {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM' || code === 'ENOSPC') {
      const why = code === 'ENOSPC' ? '服务器磁盘空间不足' : '备份目录不可写（请检查 server 容器对备份卷的挂载权限）';
      return new AppError(why, 500, 'RESTORE_NOT_WRITABLE');
    }
    return e as Error;
  }
}

async function readHead(file: string, n: number): Promise<Buffer> {
  const { open } = await import('node:fs/promises');
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(n);
    const { bytesRead } = await fh.read(buf, 0, n, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }
}

/** 客户端给的文件名只用于审计展示：去掉控制字符并截断，永远不参与路径拼接 */
function safeLabel(name: string): string {
  // eslint-disable-next-line no-control-regex
  return name.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
}
