import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PROJECT_AREAS } from '@fm/shared';
import type { Services } from '../app';
import { access, actorOf } from '../auth/plugin';
import { versionOnly } from './versioned';

/** 区域：仅甘肃电信 / 安徽铁通 */
const areaSchema = z.enum(PROJECT_AREAS, { message: `区域只能是：${PROJECT_AREAS.join('、')}` });

/** 单个项目合同价上限（分）：100 亿元。与前端 MAX_CONTRACT_PRICE_YUAN 保持一致 */
const MAX_CONTRACT_PRICE_CENTS = 10_000_000_000 * 100;

/** 金额一律整数分（前端用 toCents 转换后再提交）；拒绝小数、负数、NaN/Infinity 与过大的值 */
const cents = z
  .number({ invalid_type_error: '合同价必须是数字' })
  .int('合同价必须是整数分')
  .min(0, '合同价不能为负数')
  .max(MAX_CONTRACT_PRICE_CENTS, '合同价过大');

const projectEntry = z.object({
  projectId: z.string().min(1),
  contractPrice: cents
});

/** 项目归入合同不入账（入账在项目里把「企信收到钱」切换为是时发生），所以不再接收 settlement（传了也会被忽略） */
const baseSchema = z.object({
  contractNo: z.string().trim().min(1, '合同编号不能为空').max(50),
  /** 备注：新增时省略 = 空；修改时省略 = 保持原值，传空字符串 = 清空（与批次备注同样上限 200 字） */
  note: z.string().trim().max(200, '备注不能超过 200 个字符').optional(),
  projects: z.array(projectEntry).max(1000)
});
/** 新增合同必须指定所属批次 */
const createSchema = baseSchema.extend({ batchId: z.string().min(1, '请选择所属批次') });
/** 修改合同：batchId 可省略（保持不变），指定则移到该批次 */
const updateSchema = baseSchema.extend({ batchId: z.string().min(1).optional(), version: z.number().int() });

export function registerContractRoutes(app: FastifyInstance, { contracts }: Services): void {
  /** 合同列表；?batchId=xxx 只返回该批次下的合同；?area= 只返回属于该区域批次的合同 */
  app.get('/api/contracts', { config: access('data:read') }, async (req) => {
    const { batchId, area } = z.object({ batchId: z.string().min(1).optional(), area: areaSchema.optional() }).parse(req.query);
    return contracts.list(batchId, area);
  });

  app.get('/api/contracts/:id', { config: access('data:read') }, async (req) => contracts.get((req.params as { id: string }).id));

  /** 新增合同：归属某个批次，从未结算项目里挑选并设置合同价 */
  app.post('/api/contracts', { config: access('data:write') }, async (req, reply) => {
    const created = await contracts.create(actorOf(req), createSchema.parse(req.body));
    return reply.status(201).send(created);
  });

  /** 修改合同编号 / 所属批次与其下项目的合同价 */
  app.patch('/api/contracts/:id', { config: access('data:write') }, async (req) =>
    contracts.update(actorOf(req), (req.params as { id: string }).id, updateSchema.parse(req.body))
  );

  /** 「删除」合同：不物理删除，仅归档，并清空其下项目的合同归属 */
  app.post('/api/contracts/:id/archive', { config: access('data:write') }, async (req) =>
    contracts.archive(actorOf(req), (req.params as { id: string }).id, versionOnly(req.body))
  );
}
