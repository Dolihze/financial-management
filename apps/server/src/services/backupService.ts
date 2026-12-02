import { createReadStream } from 'node:fs';
import { mkdir, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import type { Actor } from '../auth/actor';
import type { Db } from '../db/database';
import { AppError, newId } from '../utils';
import { writeAudit } from './audit';

/** 数据库备份：`pg_backup.sh` 产出，形如 fm-20260101T030000Z.dump */
const DB_BACKUP_RE = /^fm-\d{8}T\d{6}Z\.dump$/;
/** 附件备份：`backup_loop.sh` 产出，形如 fm-attachments-20260101T030000Z.tar.gz */
const ATTACHMENT_BACKUP_RE = /^fm-attachments-\d{8}T\d{6}Z\.tar\.gz$/;

/** 「立即备份」请求文件所在的子目录（相对备份目录）。备份容器监听它；后端只会往这里写空文件 */
export const BACKUP_REQUEST_DIR = '.requests';

export type BackupKind = 'database' | 'attachments';

export interface BackupFile {
  name: string;
  kind: BackupKind;
  size: number;
  /** 文件最后修改时间（ISO），即备份完成时间 */
  createdAt: string;
}

export interface BackupStatus {
  /** 是否配置了备份目录；false 时前端提示「未启用」，其余接口会返回 404 */
  enabled: boolean;
  files: BackupFile[];
}

function kindOf(name: string): BackupKind | null {
  if (DB_BACKUP_RE.test(name)) return 'database';
  if (ATTACHMENT_BACKUP_RE.test(name)) return 'attachments';
  return null;
}

/** 文件名里的时间戳（20260101T030000Z）。排序要按它，而不是按整个文件名：否则 fm-attachments-* 会整体排在 fm-2026* 之前 */
function stampOf(name: string): string {
  return /\d{8}T\d{6}Z/.exec(name)?.[0] ?? '';
}

/**
 * 备份文件的列表 / 下载 / 请求立即备份。
 *
 * 备份本身不在后端进程里做：后端镜像是纯 JS，不带 pg_dump，也不应该让一次大备份拖垮后端的内存与 CPU。
 * 真正的备份由独立的 backup 容器（`deploy/backup/backup_loop.sh` + `pg_backup.sh`）完成，
 * 后端只通过共享的备份目录**读**它们产出的文件，并用「请求文件」通知它立刻备份一次。
 *
 * 安全约定：
 * - 文件名只接受白名单正则（fm-<时间>.dump / fm-attachments-<时间>.tar.gz），不允许任何路径成分，
 *   所以无法通过文件名读到备份目录之外的文件，也读不到 .partial / .sha256 / 请求文件；
 * - 后端对备份目录只写一种东西：`.requests/` 下的空文件，从不修改或删除备份本身。
 */
export class BackupService {
  /** dir 为空 = 功能未启用（没配置 FM_BACKUP_DIR） */
  constructor(
    private readonly db: Db,
    private readonly dir: string | undefined
  ) {}

  get enabled(): boolean {
    return !!this.dir;
  }

  private requireDir(): string {
    if (!this.dir) throw new AppError('未启用备份功能（服务器没有配置 FM_BACKUP_DIR）', 404, 'BACKUP_DISABLED');
    return this.dir;
  }

  /** 列出备份文件，最新的在前。目录不存在（备份容器还没产出过文件）时返回空列表 */
  async list(): Promise<BackupStatus> {
    if (!this.dir) return { enabled: false, files: [] };
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { enabled: true, files: [] };
      throw e;
    }
    const files: BackupFile[] = [];
    for (const name of names) {
      const kind = kindOf(name);
      if (!kind) continue;
      try {
        const st = await stat(join(this.dir, name));
        if (st.isFile()) files.push({ name, kind, size: st.size, createdAt: st.mtime.toISOString() });
      } catch {
        // 列目录与 stat 之间被保留策略清理掉了：忽略即可
      }
    }
    // 时间新的在前；同一时间点数据库备份排在附件备份前面
    files.sort((a, b) => {
      const sa = stampOf(a.name);
      const sb = stampOf(b.name);
      if (sa !== sb) return sa < sb ? 1 : -1;
      return a.kind === b.kind ? 0 : a.kind === 'database' ? -1 : 1;
    });
    return { enabled: true, files };
  }

  /** 打开一个备份文件用于下载。写审计在流开始之前（下载一旦发出就已经拿走了数据） */
  async open(actor: Actor, name: string): Promise<{ file: BackupFile; stream: Readable }> {
    const dir = this.requireDir();
    const kind = kindOf(name);
    // 白名单不通过一律当作「不存在」，不泄露目录里还有什么
    if (!kind) throw new AppError('备份文件不存在', 404, 'NOT_FOUND');
    const full = join(dir, name);
    let st;
    try {
      st = await stat(full);
    } catch {
      throw new AppError('备份文件不存在（可能已被保留策略清理）', 404, 'NOT_FOUND');
    }
    if (!st.isFile()) throw new AppError('备份文件不存在', 404, 'NOT_FOUND');
    await writeAudit(this.db, actor, 'backup', name, 'download', { kind, size: st.size });
    return { file: { name, kind, size: st.size, createdAt: st.mtime.toISOString() }, stream: createReadStream(full) };
  }

  /**
   * 请求备份容器立刻备份一次：往 `.requests/` 写一个空文件即可，容器发现后执行并删除它。
   * 请求是异步的：这里返回只代表「已通知」，备份完成后会出现在列表里。
   */
  async requestRun(actor: Actor): Promise<{ requestId: string }> {
    const dir = this.requireDir();
    const requestId = newId();
    const reqDir = join(dir, BACKUP_REQUEST_DIR);
    try {
      await mkdir(reqDir, { recursive: true });
      await writeFile(join(reqDir, `${requestId}.req`), '', { flag: 'wx' });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EROFS' || code === 'EACCES' || code === 'EPERM') {
        throw new AppError('备份目录不可写，无法请求立即备份（请检查 server 容器对备份卷的挂载权限）', 500, 'BACKUP_NOT_WRITABLE');
      }
      throw e;
    }
    await writeAudit(this.db, actor, 'backup', requestId, 'request', {});
    return { requestId };
  }
}
