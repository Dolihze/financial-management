import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PROJECT_AREAS } from '@fm/shared';
import type { Services } from '../app';
import { access, actorOf } from '../auth/plugin';
import { versionOnly } from './versioned';
import { AppError } from '../utils';

/** 金额一律整数分（前端用 toCents 转换后再提交） */
const cents = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** 区域：仅甘肃电信 / 安徽铁通 */
const area = z.enum(PROJECT_AREAS, { message: `区域只能是：${PROJECT_AREAS.join('、')}` });

/** 入账日期，YYYY-MM-DD，且必须是真实存在的日期 */
const postingDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, '入账日期格式应为 YYYY-MM-DD')
  .refine((s) => {
    const d = new Date(s + 'T00:00:00Z');
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }, '入账日期不是有效日期');

/** 某个字段切换为是时用户选择的入账信息（账户 / 日期 / 往来单位），在服务层校验必填 */
const postingChoice = z.object({
  accountId: z.string().min(1).optional(),
  date: postingDate.optional(),
  counterpartyId: z.string().min(1).optional()
});

const updateSchema = z.object({
  /** 乐观锁：打开编辑页时拿到的项目 version，必填 */
  version: z.number().int(),
  // 批次号随所属合同派生，不能通过项目接口修改：即使请求里带了 batchNo 也会被忽略（zod 默认剔除未声明字段）
  /** 改归属合同：省略保持不变；批次号随新合同自动同步 */
  contractId: z.string().min(1).optional(),
  /** 区域：可省略，省略时保持原值 */
  area: area.optional(),
  region: z.string().trim().max(50),
  name: z.string().trim().min(1).max(100),
  contractPrice: cents,
  qxReceived: cents,
  qxSubcontractFee: cents,
  chenPei: cents,
  qxProfit: cents,
  /** 企信收到钱：可省略，省略时保持原值（不入账/不回退）；否→是入账（金额取企信实收），是→否回退 */
  shPaid: z.boolean().optional(),
  paidSubcontractor: z.boolean(),
  paidChenPei: z.boolean(),
  /** 备注：可省略，省略时保持库里原值 */
  note: z.string().trim().max(500).optional(),
  /** 本次保存有字段从否切到是（入账）时必填，在服务层校验 */
  postingAccountId: z.string().min(1).optional(),
  /** 「支付下家」切换为是时必填的往来单位（在服务层校验） */
  postingCounterpartyId: z.string().min(1).optional(),
  /** 入账日期，YYYY-MM-DD，且必须是真实存在的日期 */
  postingDate: postingDate.optional(),
  /** 按字段分别指定入账账户 / 日期 / 往来单位；省略的项回退到上面的 postingAccountId / postingDate / postingCounterpartyId */
  postings: z
    .object({
      qx_received: postingChoice.optional(),
      paid_subcontractor: postingChoice.optional(),
      paid_chen_pei: postingChoice.optional()
    })
    .optional()
});

/** 新建项目：不归属合同（出现在未结算项目表）、企信收到钱固定为否，所以不接收这些字段 */
const createSchema = z.object({
  /** 区域：可省略，省略时为甘肃电信 */
  area: area.optional(),
  region: z.string().trim().max(50),
  name: z.string().trim().min(1, '项目名称不能为空').max(100),
  contractPrice: cents,
  qxReceived: cents,
  qxSubcontractFee: cents,
  chenPei: cents,
  qxProfit: cents,
  note: z.string().trim().max(500).optional()
});

/** 批量重算：每项给出按公式算好的四个金额（整数分）；合同价与是/否标记不变 */
const batchRecalcSchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().min(1),
        version: z.number().int(),
        qxReceived: cents,
        qxSubcontractFee: cents,
        chenPei: cents,
        qxProfit: cents
      })
    )
    .min(1, '请至少选择一个项目')
    .max(500)
});

export function registerProjectRoutes(app: FastifyInstance, { projects }: Services): void {
  /**
   * 项目列表；?contractId=xxx 只返回该合同下的项目；
   * ?settled=true 只返回已归入合同的项目（已结算项目表），?settled=false 只返回未归入合同的项目（未结算项目表）；
   * ?area=甘肃电信|安徽铁通 只返回该区域的项目。
   */
  app.get('/api/projects', { config: access('data:read') }, async (req) => {
    const { contractId, settled, area: areaQ } = z
      .object({ contractId: z.string().min(1).optional(), settled: z.enum(['true', 'false']).optional(), area: area.optional() })
      .parse(req.query);
    return projects.list(contractId, settled === undefined ? undefined : settled === 'true', areaQ);
  });

  /** 新建项目（未结算项目表的「新建项目」） */
  app.post('/api/projects', { config: access('data:write') }, async (req, reply) =>
    reply.status(201).send(await projects.create(actorOf(req), createSchema.parse(req.body)))
  );

  // 注意：固定路径必须先于 /api/projects/:id 注册
  /** 已有的地市列表（去重），供地市下拉选择 */
  app.get('/api/projects/regions', { config: access('data:read') }, async () => projects.regions());

  /** 批量重算金额：已入账字段会同步调整对应流水金额并在流水备注留下记录；整批同一事务 */
  app.post('/api/projects/batch-recalc', { config: access('data:write') }, async (req) =>
    projects.batchRecalc(actorOf(req), batchRecalcSchema.parse(req.body).items)
  );

  app.get('/api/projects/import/template', { config: access('data:read') }, async (_req, reply) => {
    const buf = await projects.buildTemplate();
    return reply
      .header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent('项目导入模板.xlsx')}`)
      .send(buf);
  });

  /** 预览：multipart 上传 file，不写库 */
  app.post('/api/projects/import/preview', { config: access('data:write') }, async (req) => {
    const file = await req.file();
    if (!file) throw new AppError('请上传 Excel 文件');
    return projects.preview(await file.toBuffer());
  });

  /** 确认导入：合同编号已存在则更新，否则新增 */
  app.post('/api/projects/import/commit', { config: access('data:write') }, async (req, reply) => {
    const file = await req.file();
    if (!file) throw new AppError('请上传 Excel 文件');
    const result = await projects.commit(actorOf(req), await file.toBuffer(), file.filename);
    return reply.status(201).send(result);
  });

  app.get('/api/projects/:id', { config: access('data:read') }, async (req) => projects.get((req.params as { id: string }).id));

  /** 修改项目（整体保存）。手工修改会在下次导入同名项目时被 Excel 覆盖 */
  app.patch('/api/projects/:id', { config: access('data:write') }, async (req) =>
    projects.update(actorOf(req), (req.params as { id: string }).id, updateSchema.parse(req.body))
  );

  /** 「删除」项目：不物理删除，仅归档 */
  app.post('/api/projects/:id/archive', { config: access('data:write') }, async (req) =>
    projects.archive(actorOf(req), (req.params as { id: string }).id, versionOnly(req.body))
  );
}
