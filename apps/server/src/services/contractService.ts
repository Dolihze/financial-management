import { batchTitleOf, type Contract, type ContractDetail, type CreateContractInput, type ProjectArea, type UpdateContractInput } from '@fm/shared';
import type { Actor } from '../auth/actor';
import { isUniqueViolation, type Db, type Queryable } from '../db/database';
import { raceWindow } from '../testing/hooks';
import { AppError, assertUpdated, assertVersion, newId, nowIso } from '../utils';
import { writeAudit } from './audit';
import { UNBATCHED_NO } from './batchService';
import { assertBatchWritable } from './sealGuard';


interface ContractRow {
  id: string;
  contract_no: string;
  batch_id: string;
  area: ProjectArea;
  batch_no: number;
  note: string;
  created_at: string;
  updated_at: string;
  version: number;
}

const CONTRACT_SELECT = `SELECT c.id, c.contract_no, c.batch_id, b.area, b.batch_no, c.note, c.created_at, c.updated_at, c.version
  FROM contract c JOIN batch b ON b.id = c.batch_id`;

/**
 * 合同管理（项目管理第二层：批次 → 合同 → 项目）。
 * - 每个合同必须属于一个批次（batch_id）；项目的批次号（project.batch_no）随合同所属批次派生并同步维护。
 * - 合同总价不落库：= 其下项目「合同价」之和（整数分求和，不做浮点运算）。
 * - 新增合同：从尚未归入任何合同（= 未结算）的项目中挑选，并给每个项目设置合同价。
 * - 项目归入合同后：project.contract_id / contract_no / batch_no 一并设置。
 * - 是否结算由项目的合同字段是否有值决定：归入合同 = 变为已结算项目。归入本身不入账；
 *   企信实收的入账在编辑项目里把「企信收到钱」切换为是时才发生（见 ProjectService）。
 * - 删除合同：不物理删除，归档合同，并清空其下项目的合同归属与批次号（项目回到未结算）。
 *
 * 并发：写事务内会先锁住相关批次行（SELECT ... FOR UPDATE）再重新检查存档状态，
 * 避免「检查通过 → 别人同时存档 → 仍然写入」的竞态；项目被同时归入两个合同由事务内的行锁 + 重新校验兜底。
 */
export class ContractService {
  constructor(private readonly db: Db) {}


  private async summaryOf(row: ContractRow, db: Queryable = this.db): Promise<Contract> {
    const agg = (await db.get<{ total: number; qxReceived: number; qxProfit: number; n: number }>(
      `SELECT COALESCE(SUM(contract_price), 0) AS total, COALESCE(SUM(qx_received), 0) AS "qxReceived",
              COALESCE(SUM(qx_profit), 0) AS "qxProfit", COUNT(*) AS n
       FROM project WHERE contract_id = ? AND archived = 0`,
      row.id
    ))!;
    const regions = (
      await db.all<{ region: string }>(
        `SELECT region FROM (SELECT DISTINCT region FROM project WHERE contract_id = ? AND archived = 0 AND region <> '') r ORDER BY region COLLATE "C"`,
        row.id
      )
    ).map((r) => r.region);
    return {
      id: row.id,
      batchId: row.batch_id,
      area: row.area,
      batchNo: row.batch_no,
      contractNo: row.contract_no,
      totalPrice: agg.total,
      qxReceived: agg.qxReceived,
      qxProfit: agg.qxProfit,
      projectCount: agg.n,
      regions,
      note: row.note,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      version: row.version
    };
  }

  /**
   * 合同列表；传 batchId 时只返回该批次下的合同（批次必须存在）；传 area 只返回属于该区域批次下的合同。
   */
  async list(batchId?: string, area?: ProjectArea): Promise<Contract[]> {
    if (batchId !== undefined) await this.assertBatchExists(batchId);
    const conds = ['c.archived = 0'];
    const args: string[] = [];
    if (batchId !== undefined) {
      conds.push('c.batch_id = ?');
      args.push(batchId);
    }
    if (area !== undefined) {
      conds.push('b.area = ?');
      args.push(area);
    }
    const rows = await this.db.all<ContractRow>(`${CONTRACT_SELECT} WHERE ${conds.join(' AND ')} ORDER BY c.created_at DESC, c.seq DESC`, ...args);
    return Promise.all(rows.map((r) => this.summaryOf(r)));
  }

  private async row(id: string, db: Queryable = this.db): Promise<ContractRow> {
    const r = await db.get<ContractRow>(`${CONTRACT_SELECT} WHERE c.id = ? AND c.archived = 0`, id);
    if (!r) throw new AppError('合同不存在', 404, 'NOT_FOUND');
    return r;
  }

  async get(id: string, db: Queryable = this.db): Promise<ContractDetail> {
    const row = await this.row(id, db);
    const projects = await db.all<ContractDetail['projects'][number]>(
      `SELECT id, name, batch_no AS "batchNo", region, contract_price AS "contractPrice"
       FROM project WHERE contract_id = ? AND archived = 0 ORDER BY created_at DESC, seq DESC`,
      id
    );
    return { ...(await this.summaryOf(row, db)), projects };
  }

  private async assertBatchExists(batchId: string, db: Queryable = this.db): Promise<{ id: string; area: ProjectArea; batchNo: number }> {
    const b = await db.get<{ id: string; area: ProjectArea; batch_no: number }>('SELECT id, area, batch_no FROM batch WHERE id = ? AND archived = 0', batchId);
    if (!b) throw new AppError('批次不存在', 404, 'NOT_FOUND');
    return { id: b.id, area: b.area, batchNo: b.batch_no };
  }

  /** 严格一致：合同所属批次的区域，必须与其下每个项目的区域相同（甘肃电信的批次只能放甘肃电信项目，安徽铁通同理） */
  private async assertProjectsInArea(db: Queryable, batch: { area: ProjectArea; batchNo: number }, projects: Array<{ projectId: string }>): Promise<void> {
    for (const p of projects) {
      const hit = await db.get<{ name: string; area: ProjectArea }>('SELECT name, area FROM project WHERE id = ? AND archived = 0', p.projectId);
      if (hit && hit.area !== batch.area) {
        throw new AppError(
          `项目「${hit.name}」属于${hit.area}，不能放进${batch.area}的「${batchTitleOf(batch.area, batch.batchNo)}」`,
          409,
          'AREA_MISMATCH'
        );
      }
    }
  }

  /** 项目冗余的批次号：「未分批」兜底批次对应 NULL */
  private projectBatchNo(batchNo: number): number | null {
    return batchNo === UNBATCHED_NO ? null : batchNo;
  }

  private assertNoDuplicateProjects(projects: Array<{ projectId: string }>): void {
    const seen = new Set<string>();
    for (const p of projects) {
      if (seen.has(p.projectId)) throw new AppError('同一个项目不能重复加入合同', 400, 'VALIDATION');
      seen.add(p.projectId);
    }
  }

  /** 合同总价 = 各项目合同价（整数分）之和，不能超出安全整数范围 */
  private assertTotalInRange(projects: Array<{ contractPrice: number }>): void {
    let sum = 0;
    for (const p of projects) {
      sum += p.contractPrice;
      if (!Number.isSafeInteger(sum)) throw new AppError('合同总价超出允许范围', 400, 'VALIDATION');
    }
  }

  private async assertContractNoFree(contractNo: string, exceptId?: string, db: Queryable = this.db): Promise<void> {
    const clash = await db.get('SELECT 1 AS x FROM contract WHERE contract_no = ? AND archived = 0 AND id <> ?', contractNo, exceptId ?? '');
    if (clash) throw new AppError(`合同编号「${contractNo}」已存在`, 409, 'DUPLICATE_CONTRACT_NO');
  }

  /**
   * 校验待归入合同的项目：必须存在、未归档、尚未归入任何合同（未归入合同 = 未结算）。
   * 在事务内调用：先对这些项目行加锁（按 id 排序避免死锁）再校验，防止同一项目被并发归入两个合同。归入合同不入账。
   */
  private async assertProjectsAttachable(tx: Queryable, projects: Array<{ projectId: string }>): Promise<void> {
    const ids = projects.map((p) => p.projectId).sort();
    if (ids.length) await tx.all('SELECT id FROM project WHERE id = ANY(?) ORDER BY id FOR UPDATE', ids);
    for (const p of projects) {
      const hit = await tx.get<{ name: string; contractId: string | null }>('SELECT name, contract_id AS "contractId" FROM project WHERE id = ? AND archived = 0', p.projectId);
      if (!hit) throw new AppError('所选项目不存在', 404, 'NOT_FOUND');
      if (hit.contractId) throw new AppError(`项目「${hit.name}」已归入其他合同`, 409, 'PROJECT_ALREADY_IN_CONTRACT');
    }
    await raceWindow(); // 测试用：检查已通过、尚未写入
  }

  /** 事务内锁住批次行并重新检查它没有被存档（先锁后查，避免与并发存档交错） */
  private async lockWritableBatch(tx: Queryable, batchId: string): Promise<void> {
    await tx.get('SELECT id FROM batch WHERE id = ? FOR UPDATE', batchId);
    await assertBatchWritable(tx, batchId);
    await raceWindow(); // 测试用：存档状态已检查、尚未写入
  }

  /** 新增合同：归属某个批次，挑选未结算项目并设置各自的合同价；归入合同不入账，整个过程一个事务 */
  async create(actor: Actor, input: CreateContractInput): Promise<ContractDetail> {
    const contractNo = input.contractNo.trim();
    if (!contractNo) throw new AppError('合同编号不能为空', 400, 'VALIDATION');
    if (input.projects.length === 0) throw new AppError('请至少选择一个未结算项目加入合同', 400, 'VALIDATION');
    this.assertNoDuplicateProjects(input.projects);
    this.assertTotalInRange(input.projects);
    await this.assertContractNoFree(contractNo);
    const batch = await this.assertBatchExists(input.batchId);
    await assertBatchWritable(this.db, batch.id); // 不能往已存档的批次里新增合同

    const now = nowIso();
    const id = newId();
    await this.db.transaction(async (tx) => {
      await this.lockWritableBatch(tx, batch.id);
      // 先校验所有项目都存在、未归档、尚未归入合同，且区域与批次一致，再写库
      await this.assertProjectsAttachable(tx, input.projects);
      await this.assertProjectsInArea(tx, batch, input.projects);
      try {
        await tx.transaction((sp) =>
          sp.run(
            'INSERT INTO contract (id, contract_no, batch_id, note, archived, created_at, updated_at, device_id) VALUES (?,?,?,?,0,?,?,?)',
            id, contractNo, batch.id, (input.note ?? '').trim(), now, now, actor.id
          )
        );
      } catch (e) {
        // 并发创建同编号合同：由部分唯一索引兜底
        if (isUniqueViolation(e)) throw new AppError(`合同编号「${contractNo}」已存在`, 409, 'DUPLICATE_CONTRACT_NO');
        throw e;
      }
      const pb = this.projectBatchNo(batch.batchNo);
      for (const p of input.projects) {
        // 守卫 contract_id IS NULL：纵深防御——即使上面的行锁被绕过，数据库也只允许「尚未归入合同」的项目被归入
        const { changes } = await tx.run(
          'UPDATE project SET contract_id = ?, contract_no = ?, batch_no = ?, contract_price = ?, updated_at = ?, version = version + 1, device_id = ? WHERE id = ? AND contract_id IS NULL AND archived = 0',
          id, contractNo, pb, p.contractPrice, now, actor.id, p.projectId
        );
        if (changes === 0) throw new AppError('项目已归入其他合同或已被删除，请刷新后重试', 409, 'PROJECT_ALREADY_IN_CONTRACT');
      }
      await writeAudit(tx, actor, 'contract', id, 'create', {
        contractNo, batchId: batch.id, batchNo: batch.batchNo, note: (input.note ?? '').trim(), projects: input.projects
      });
    });
    return this.get(id);
  }

  /**
   * 修改合同编号 / 所属批次及项目合同价；也可加入新项目。
   * - 本合同已有项目：只改合同价。
   * - 其他项目：必须存在、未归档、未归入任何合同，才能加入本合同（与新增合同同一规则；加入不入账）。
   * - 指定了不同的 batchId：合同连同其下项目一起移到该批次。
   * - 不在这里移除项目。整个过程一个事务，任一校验失败都不落库。
   */
  async update(actor: Actor, id: string, input: UpdateContractInput): Promise<ContractDetail> {
    const current = await this.get(id);
    const contractNo = input.contractNo.trim();
    if (!contractNo) throw new AppError('合同编号不能为空', 400, 'VALIDATION');
    // 备注省略 = 保持原值（如只加项目 / 改合同价的请求不会清掉备注）；传空字符串才是清空
    const note = input.note === undefined ? current.note : input.note.trim();
    this.assertNoDuplicateProjects(input.projects);
    await this.assertContractNoFree(contractNo, id);
    const batch =
      input.batchId === undefined ? { id: current.batchId, area: current.area, batchNo: current.batchNo } : await this.assertBatchExists(input.batchId);

    // 合同原来所在的批次、要移去的目标批次都不能是存档批次
    await assertBatchWritable(this.db, current.batchId);
    await assertBatchWritable(this.db, batch.id);
    assertVersion(current.version, input.version, '合同'); // 存档只读优先于版本比对
    const members = new Set(current.projects.map((p) => p.id));
    const existing = input.projects.filter((p) => members.has(p.projectId));
    const added = input.projects.filter((p) => !members.has(p.projectId));

    // 最终总价 = 请求里的价格 + 请求里未出现的已有项目的原价
    const sent = new Set(input.projects.map((p) => p.projectId));
    this.assertTotalInRange([...input.projects, ...current.projects.filter((p) => !sent.has(p.id))]);

    const now = nowIso();
    await this.db.transaction(async (tx) => {
      // 锁住涉及的批次（按 id 排序，避免与别的事务死锁）后再重新检查存档状态
      for (const batchId of [...new Set([current.batchId, batch.id])].sort()) await this.lockWritableBatch(tx, batchId);
      // 锁住合同行后在事务内重新核对 version：与并发的另一次编辑串行化
      const locked = await tx.get<{ version: number }>('SELECT version FROM contract WHERE id = ? FOR UPDATE', id);
      assertVersion(locked!.version, input.version, '合同');
      // 待加入的项目：先全部校验再写库
      await this.assertProjectsAttachable(tx, added);
      // 区域严格一致：新加入的项目、以及随合同一起移动的已有项目，都必须与目标批次同一区域
      await this.assertProjectsInArea(tx, batch, [...added, ...current.projects.map((p) => ({ projectId: p.id }))]);

      try {
        await tx.transaction((sp) =>
          sp.run(
            'UPDATE contract SET contract_no = ?, batch_id = ?, note = ?, updated_at = ?, version = version + 1, device_id = ? WHERE id = ? AND version = ?',
            contractNo, batch.id, note, now, actor.id, id, input.version
          )
        ).then(({ changes }) => assertUpdated(changes, '合同'));
      } catch (e) {
        if (isUniqueViolation(e)) throw new AppError(`合同编号「${contractNo}」已存在`, 409, 'DUPLICATE_CONTRACT_NO');
        throw e;
      }
      for (const p of added) {
        const { changes } = await tx.run(
          'UPDATE project SET contract_id = ?, contract_price = ?, updated_at = ?, version = version + 1, device_id = ? WHERE id = ? AND contract_id IS NULL AND archived = 0',
          id, p.contractPrice, now, actor.id, p.projectId
        );
        if (changes === 0) throw new AppError('项目已归入其他合同或已被删除，请刷新后重试', 409, 'PROJECT_ALREADY_IN_CONTRACT');
      }

      // 合同编号文本、批次号同步到其下全部项目（含刚加入的）
      await tx.run(
        'UPDATE project SET contract_no = ?, batch_no = ?, updated_at = ?, version = version + 1 WHERE contract_id = ? AND archived = 0',
        contractNo, this.projectBatchNo(batch.batchNo), now, id
      );
      for (const p of existing) {
        await tx.run('UPDATE project SET contract_price = ?, updated_at = ?, version = version + 1 WHERE id = ? AND contract_id = ?', p.contractPrice, now, p.projectId, id);
      }
      await writeAudit(tx, actor, 'contract', id, 'update', {
        before: {
          contractNo: current.contractNo,
          batchId: current.batchId,
          note: current.note,
          projects: current.projects.map((p) => ({ projectId: p.id, contractPrice: p.contractPrice }))
        },
        after: { contractNo, batchId: batch.id, note, projects: input.projects },
        addedProjects: added.map((p) => p.projectId)
      });
    });
    return this.get(id);
  }

  /**
   * 「删除」合同 = 归档（不物理删除）。只有合同内部没有任何（未归档）项目时才允许删除：
   * 有项目时拒绝（409），避免一次删除悄悄把一批项目踢出合同；要删请先到合同里把项目删除。
   * 判断与写库在同一事务里，避免检查后又有项目被加入。
   */
  async archive(actor: Actor, id: string, expectedVersion: number): Promise<Contract> {
    const current = await this.get(id);
    await assertBatchWritable(this.db, current.batchId);
    assertVersion(current.version, expectedVersion, '合同');
    const now = nowIso();
    await this.db.transaction(async (tx) => {
      await this.lockWritableBatch(tx, current.batchId);
      await tx.get('SELECT id FROM contract WHERE id = ? FOR UPDATE', id);
      const n = (await tx.get<{ n: number }>('SELECT COUNT(*) AS n FROM project WHERE contract_id = ? AND archived = 0', id))!.n;
      if (n > 0) {
        throw new AppError(`合同「${current.contractNo}」下还有 ${n} 个项目，不能删除。请先删除或处理其下的项目`, 409, 'CONTRACT_HAS_PROJECTS');
      }
      const { changes } = await tx.run(
        'UPDATE contract SET archived = 1, updated_at = ?, version = version + 1, device_id = ? WHERE id = ? AND version = ?',
        now, actor.id, id, expectedVersion
      );
      assertUpdated(changes, '合同');
      await writeAudit(tx, actor, 'contract', id, 'archive', { contractNo: current.contractNo, batchNo: current.batchNo });
    });
    return current;
  }
}
