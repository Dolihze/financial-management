import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { MAX_BATCH_YEAR, PROJECT_AREAS } from '@fm/shared';
import type { Services } from '../app';
import { access, actorOf } from '../auth/plugin';
import { versionOnly } from './versioned';
import { MAX_BATCH_NO } from '../services/batchService';

/** 区域：仅甘肃电信 / 安徽铁通 */
const areaSchema = z.enum(PROJECT_AREAS, { message: `区域只能是：${PROJECT_AREAS.join('、')}` });

const bodySchema = z.object({
  /** 区域：新增时省略 = 甘肃电信；修改时不能改（传了不同的值服务层拒绝） */
  area: areaSchema.optional(),
  /** 甘肃电信 = 批次号（0 ~ MAX_BATCH_NO，0 仅「未分批」）；安徽铁通 = 年份（范围由服务层按区域校验） */
  batchNo: z
    .number({ invalid_type_error: '批次号必须是数字' })
    .int('批次号必须是整数')
    .min(0, '批次号不能为负数')
    .max(Math.max(MAX_BATCH_NO, MAX_BATCH_YEAR), '批次号过大'),
  note: z.string().trim().max(200, '备注不能超过 200 个字符').optional()
});

/** 存档：每个批次带上自己的 version（任一批次已被改动则整体 409 VERSION_CONFLICT） */
const sealSchema = z.object({
  batches: z.array(z.object({ id: z.string().min(1), version: z.number().int() })).min(1, '请至少选择一个批次').max(1000)
});

/** 修改批次：version 必填 */
const updateSchema = bodySchema.extend({ version: z.number().int() });

export function registerBatchRoutes(app: FastifyInstance, { batches }: Services): void {
  /**
   * 批次列表；?sealed=false 只返回正在结算中的批次，?sealed=true 只返回存档的批次，省略 = 全部。
   * ?area= 只返回该区域的批次（甘肃电信按批次号、安徽铁通按年份）。
   */
  app.get('/api/batches', { config: access('data:read') }, async (req) => {
    const { sealed, area } = z.object({ sealed: z.enum(['true', 'false']).optional(), area: areaSchema.optional() }).parse(req.query);
    return batches.list(sealed === undefined ? undefined : sealed === 'true', area);
  });

  /**
   * 存档：手动挑选若干批次；存档时再校验一次，批次下所有项目的企信收到钱 / 支付下家 / 支付陈沛必须全部为是（安徽铁通只要求企信收到钱为是），
   * 任一批次不满足则 409 并整体拒绝（都不存档）。固定路径，先于 /api/batches/:id 注册。
   */
  app.post('/api/batches/seal', { config: access('data:write') }, async (req) =>
    batches.seal(actorOf(req), sealSchema.parse(req.body).batches)
  );

  /** 取消存档：把批次放回正在结算中 */
  app.post('/api/batches/:id/unseal', { config: access('data:write') }, async (req) =>
    batches.unseal(actorOf(req), (req.params as { id: string }).id, versionOnly(req.body))
  );

  app.get('/api/batches/:id', { config: access('data:read') }, async (req) => batches.get((req.params as { id: string }).id));

  app.post('/api/batches', { config: access('data:write') }, async (req, reply) =>
    reply.status(201).send(await batches.create(actorOf(req), bodySchema.parse(req.body)))
  );

  app.patch('/api/batches/:id', { config: access('data:write') }, async (req) => {
    const { version, ...input } = updateSchema.parse(req.body);
    return batches.update(actorOf(req), (req.params as { id: string }).id, input, version);
  });

  /** 「删除」批次：不物理删除，仅归档；批次下有合同时拒绝 */
  app.post('/api/batches/:id/archive', { config: access('data:write') }, async (req) =>
    batches.remove(actorOf(req), (req.params as { id: string }).id, versionOnly(req.body))
  );
}
