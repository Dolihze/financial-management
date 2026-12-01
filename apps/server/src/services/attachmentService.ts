import { createReadStream, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { BatchAttachment, TransactionAttachment } from '@fm/shared';
import type { Actor } from '../auth/actor';
import type { Db } from '../db/database';
import { AppError, newId, nowIso } from '../utils';
import { writeAudit } from './audit';
import { assertBatchWritable } from './sealGuard';

/** 单个附件大小上限（与全局 multipart 的 fileSize 限制一致） */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
/** 一笔流水最多可挂的附件数 */
export const MAX_ATTACHMENTS_PER_TX = 20;

interface AttachmentRow {
  id: string;
  tx_id: string;
  file_name: string;
  stored_name: string;
  mime_type: string;
  size: number;
  created_at: string;
}

export const toAttachment = (r: AttachmentRow): TransactionAttachment => ({
  id: r.id,
  txId: r.tx_id,
  fileName: r.file_name,
  mimeType: r.mime_type,
  size: r.size,
  createdAt: r.created_at
});

interface BatchAttachmentRow {
  id: string;
  batch_id: string;
  file_name: string;
  stored_name: string;
  mime_type: string;
  size: number;
  created_at: string;
}

export const toBatchAttachment = (r: BatchAttachmentRow): BatchAttachment => ({
  id: r.id,
  batchId: r.batch_id,
  fileName: r.file_name,
  mimeType: r.mime_type,
  size: r.size,
  createdAt: r.created_at
});

/** 可在浏览器内直接预览的类型；其余类型一律按下载处理，避免 HTML/SVG 等在本机来源下执行脚本 */
export const INLINE_MIME = /^(image\/(png|jpe?g|gif|webp|bmp)|application\/pdf|text\/plain)$/i;

/** 取一个安全的扩展名（只保留字母数字，最长 10 位），用于磁盘文件名；文件名本身不会来自用户输入 */
export function safeExt(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}

/**
 * 去掉路径成分与控制字符，只保留文件名本身（浏览器一般只传文件名，但不能依赖这一点）。
 * 过长的名字截断但保留扩展名。
 */
export function sanitizeFileName(raw: string): string {
  const base = raw.replace(/\\/g, '/').split('/').pop() ?? '';
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return '未命名文件';
  if (cleaned.length <= 120) return cleaned;
  const ext = extname(cleaned).slice(0, 12);
  return cleaned.slice(0, 120 - ext.length) + ext;
}

export class AttachmentService {
  constructor(
    private readonly db: Db,
    private readonly dir: string
  ) {}

  private pathOf(storedName: string): string {
    return join(this.dir, storedName);
  }

  private async assertTxExists(txId: string): Promise<void> {
    if (!(await this.db.get('SELECT 1 AS x FROM tx WHERE id = ?', txId))) throw new AppError('交易不存在', 404, 'NOT_FOUND');
  }

  async list(txId: string): Promise<TransactionAttachment[]> {
    await this.assertTxExists(txId);
    const rows = await this.db.all<AttachmentRow>(
      'SELECT * FROM tx_attachment WHERE tx_id = ? AND deleted_at IS NULL ORDER BY created_at, seq',
      txId
    );
    return rows.map(toAttachment);
  }

  /**
   * 给流水添加一个附件：先把文件落盘，再在事务里写元数据与审计；元数据写失败时删除刚落盘的文件，
   * 保证不会留下「库里有记录但没有文件」的坏数据。
   */
  async add(actor: Actor, txId: string, file: { fileName: string; mimeType: string; data: Buffer }): Promise<TransactionAttachment> {
    await this.assertTxExists(txId);
    if (file.data.length === 0) throw new AppError('文件内容为空', 400, 'VALIDATION');
    if (file.data.length > MAX_ATTACHMENT_BYTES) {
      throw new AppError(`文件过大，单个文件不能超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`, 413, 'FILE_TOO_LARGE');
    }
    const count = (await this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM tx_attachment WHERE tx_id = ? AND deleted_at IS NULL', txId))!.c;
    if (count >= MAX_ATTACHMENTS_PER_TX) {
      throw new AppError(`一笔流水最多上传 ${MAX_ATTACHMENTS_PER_TX} 个文件`, 400, 'TOO_MANY_ATTACHMENTS');
    }

    const id = newId();
    const fileName = sanitizeFileName(file.fileName);
    const storedName = `${id}${safeExt(fileName)}`;
    const mimeType = file.mimeType || 'application/octet-stream';

    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.pathOf(storedName), file.data);
    try {
      await this.db.transaction(async (tx) => {
        await tx.run(
          `INSERT INTO tx_attachment (id, tx_id, file_name, stored_name, mime_type, size, created_at, device_id)
           VALUES (?,?,?,?,?,?,?,?)`,
          id, txId, fileName, storedName, mimeType, file.data.length, nowIso(), actor.id
        );
        await writeAudit(tx, actor, 'tx', txId, 'attach', { attachmentId: id, fileName, size: file.data.length });
      });
    } catch (e) {
      try {
        unlinkSync(this.pathOf(storedName));
      } catch {
        /* 清理失败不掩盖原始错误 */
      }
      throw e;
    }
    return this.get(id);
  }

  async get(id: string): Promise<TransactionAttachment> {
    const row = await this.db.get<AttachmentRow>('SELECT * FROM tx_attachment WHERE id = ? AND deleted_at IS NULL', id);
    if (!row) throw new AppError('文件不存在', 404, 'NOT_FOUND');
    return toAttachment(row);
  }

  /**
   * 「删除」流水文件 = 软删除（与批次文件一致）：只标记 deleted_at 并写审计，记录与磁盘文件保留。
   * 之后列表、下载都不再返回它，也不占用「最多 20 个」的名额。整笔流水被删除时才会连文件一并清理。
   */
  async remove(actor: Actor, id: string): Promise<TransactionAttachment> {
    const cur = await this.get(id);
    await this.db.transaction(async (tx) => {
      await tx.run('UPDATE tx_attachment SET deleted_at = ? WHERE id = ?', nowIso(), id);
      await writeAudit(tx, actor, 'tx', cur.txId, 'detach', { attachmentId: id, fileName: cur.fileName, size: cur.size });
    });
    return cur;
  }

  /** 打开文件内容用于下载/预览：返回元数据、读取流与是否可内联预览 */
  async open(id: string): Promise<{ meta: TransactionAttachment; stream: NodeJS.ReadableStream; inline: boolean }> {
    const row = await this.db.get<AttachmentRow>('SELECT * FROM tx_attachment WHERE id = ? AND deleted_at IS NULL', id);
    if (!row) throw new AppError('文件不存在', 404, 'NOT_FOUND');
    const path = this.pathOf(row.stored_name);
    if (!existsSync(path)) throw new AppError('文件已丢失（磁盘上找不到该文件）', 404, 'FILE_MISSING');
    return { meta: toAttachment(row), stream: createReadStream(path), inline: INLINE_MIME.test(row.mime_type) };
  }

  // ---------- 批次的相关文件（batch_attachment），与流水附件共用同一个磁盘目录 ----------

  private async assertBatchExists(batchId: string): Promise<void> {
    if (!(await this.db.get('SELECT 1 AS x FROM batch WHERE id = ?', batchId))) throw new AppError('批次不存在', 404, 'NOT_FOUND');
  }

  async listForBatch(batchId: string): Promise<BatchAttachment[]> {
    await this.assertBatchExists(batchId);
    const rows = await this.db.all<BatchAttachmentRow>(
      'SELECT * FROM batch_attachment WHERE batch_id = ? AND deleted_at IS NULL ORDER BY created_at, seq',
      batchId
    );
    return rows.map(toBatchAttachment);
  }

  /** 给批次添加一个附件：落盘与事务/回滚策略同 add() */
  async addToBatch(actor: Actor, batchId: string, file: { fileName: string; mimeType: string; data: Buffer }): Promise<BatchAttachment> {
    await this.assertBatchExists(batchId);
    await assertBatchWritable(this.db, batchId); // 存档批次不能再上传文件
    if (file.data.length === 0) throw new AppError('文件内容为空', 400, 'VALIDATION');
    if (file.data.length > MAX_ATTACHMENT_BYTES) {
      throw new AppError(`文件过大，单个文件不能超过 ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`, 413, 'FILE_TOO_LARGE');
    }
    const count = (
      await this.db.get<{ c: number }>('SELECT COUNT(*) AS c FROM batch_attachment WHERE batch_id = ? AND deleted_at IS NULL', batchId)
    )!.c;
    if (count >= MAX_ATTACHMENTS_PER_TX) {
      throw new AppError(`一个批次最多上传 ${MAX_ATTACHMENTS_PER_TX} 个文件`, 400, 'TOO_MANY_ATTACHMENTS');
    }

    const id = newId();
    const fileName = sanitizeFileName(file.fileName);
    const storedName = `${id}${safeExt(fileName)}`;
    const mimeType = file.mimeType || 'application/octet-stream';

    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.pathOf(storedName), file.data);
    try {
      await this.db.transaction(async (tx) => {
        // 事务内重新检查存档状态并锁住批次行：避免「检查通过 → 别人同时存档 → 仍写入」的竞态
        await tx.get('SELECT id FROM batch WHERE id = ? FOR UPDATE', batchId);
        await assertBatchWritable(tx, batchId);
        await tx.run(
          `INSERT INTO batch_attachment (id, batch_id, file_name, stored_name, mime_type, size, created_at, device_id)
           VALUES (?,?,?,?,?,?,?,?)`,
          id, batchId, fileName, storedName, mimeType, file.data.length, nowIso(), actor.id
        );
        await writeAudit(tx, actor, 'batch', batchId, 'attach', { attachmentId: id, fileName, size: file.data.length });
      });
    } catch (e) {
      try {
        unlinkSync(this.pathOf(storedName));
      } catch {
        /* 清理失败不掩盖原始错误 */
      }
      throw e;
    }
    return this.getBatchAttachment(id);
  }

  async getBatchAttachment(id: string): Promise<BatchAttachment> {
    const row = await this.db.get<BatchAttachmentRow>('SELECT * FROM batch_attachment WHERE id = ? AND deleted_at IS NULL', id);
    if (!row) throw new AppError('文件不存在', 404, 'NOT_FOUND');
    return toBatchAttachment(row);
  }

  /**
   * 「删除」批次文件 = 软删除：只标记 deleted_at 并写审计，记录与磁盘文件都保留（不物理删除财务数据）。
   * 之后列表、下载都不再返回它，也不占用「最多 20 个」的名额。
   */
  async removeBatchAttachment(actor: Actor, id: string): Promise<BatchAttachment> {
    const cur = await this.getBatchAttachment(id);
    await this.db.transaction(async (tx) => {
      await tx.get('SELECT id FROM batch WHERE id = ? FOR UPDATE', cur.batchId);
      await assertBatchWritable(tx, cur.batchId); // 存档批次不能再删除文件
      await tx.run('UPDATE batch_attachment SET deleted_at = ? WHERE id = ?', nowIso(), id);
      await writeAudit(tx, actor, 'batch', cur.batchId, 'detach', {
        attachmentId: id,
        fileName: cur.fileName,
        size: cur.size
      });
    });
    return cur;
  }

  async openBatchAttachment(id: string): Promise<{ meta: BatchAttachment; stream: NodeJS.ReadableStream; inline: boolean }> {
    const row = await this.db.get<BatchAttachmentRow>('SELECT * FROM batch_attachment WHERE id = ? AND deleted_at IS NULL', id);
    if (!row) throw new AppError('文件不存在', 404, 'NOT_FOUND');
    const path = this.pathOf(row.stored_name);
    if (!existsSync(path)) throw new AppError('文件已丢失（磁盘上找不到该文件）', 404, 'FILE_MISSING');
    return { meta: toBatchAttachment(row), stream: createReadStream(path), inline: INLINE_MIME.test(row.mime_type) };
  }
}
