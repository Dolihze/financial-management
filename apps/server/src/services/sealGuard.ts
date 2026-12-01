import { batchTitleOf, type ProjectArea } from '@fm/shared';
import type { Queryable } from '../db/database';
import { AppError } from '../utils';

/**
 * 存档写保护：批次存档（batch.sealed_at 有值）后整批只读。
 * 独立成纯函数模块（只依赖 db），供批次/合同/项目/附件各服务共用，避免服务之间互相依赖。
 * 批次/合同/项目不存在时都不报错，交给调用方自己的存在性校验（返回 404）。
 * db 传事务连接时，检查与随后的写入在同一个事务里。
 */

/** 批次已存档则拒绝（409 BATCH_SEALED） */
export async function assertBatchWritable(db: Queryable, batchId: string | null | undefined): Promise<void> {
  if (!batchId) return;
  const row = await db.get<{ area: ProjectArea; batch_no: number; sealed_at: string | null }>(
    'SELECT area, batch_no, sealed_at FROM batch WHERE id = ? AND archived = 0',
    batchId
  );
  if (row?.sealed_at) {
    const title = batchTitleOf(row.area, row.batch_no);
    throw new AppError(`「${title}」已存档，是只读的。请先在「存档」页取消存档后再修改`, 409, 'BATCH_SEALED');
  }
}

/** 合同所在批次已存档则拒绝 */
export async function assertContractWritable(db: Queryable, contractId: string | null | undefined): Promise<void> {
  if (!contractId) return;
  const row = await db.get<{ batch_id: string }>('SELECT batch_id FROM contract WHERE id = ? AND archived = 0', contractId);
  if (row) await assertBatchWritable(db, row.batch_id);
}

/** 项目所在合同所属批次已存档则拒绝（未归入合同的项目不属于任何批次，不受限） */
export async function assertProjectWritable(db: Queryable, projectId: string): Promise<void> {
  const row = await db.get<{ contract_id: string | null }>('SELECT contract_id FROM project WHERE id = ? AND archived = 0', projectId);
  if (row) await assertContractWritable(db, row.contract_id);
}
