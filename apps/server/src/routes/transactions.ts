import type { FastifyInstance } from 'fastify';
import { TRANSACTION_SUB_TYPES, TRANSACTION_TYPES } from '@fm/shared';
import { z } from 'zod';
import type { Services } from '../app';
import { access, actorOf } from '../auth/plugin';
import { versionFrom } from './versioned';

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式应为 YYYY-MM-DD');

const createSchema = z.object({
  occurredOn: dateSchema,
  type: z.enum(TRANSACTION_TYPES),
  subType: z.enum(TRANSACTION_SUB_TYPES).nullable().optional(),
  amount: z.number().int().positive(),
  accountId: z.string().optional(),
  categoryId: z.string().nullable().optional(),
  counterpartyId: z.string().nullable().optional(),
  note: z.string().max(500).optional()
});

/** 编辑流水：整体提交 + 乐观锁 version（必填） */
const updateSchema = createSchema.extend({ version: z.number().int() });

const querySchema = z.object({
  accountId: z.string().optional(),
  type: z.enum(TRANSACTION_TYPES).optional(),
  categoryId: z.string().optional(),
  subType: z.enum(TRANSACTION_SUB_TYPES).optional(),
  counterpartyId: z.string().optional(),
  from: dateSchema.optional(),
  to: dateSchema.optional(),
  keyword: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional()
});

export function registerTransactionRoutes(app: FastifyInstance, { transactions }: Services): void {
  app.get('/api/transactions', { config: access('data:read') }, async (req) => {
    const q = querySchema.parse(req.query);
    return transactions.list(q);
  });

  // 与列表相同的筛选条件，返回全部命中数据（不分页）的盈亏统计
  app.get('/api/transactions/summary', { config: access('data:read') }, async (req) => {
    const q = querySchema.parse(req.query);
    return transactions.summary(q);
  });

  app.get('/api/transactions/:id', { config: access('data:read') }, async (req) => transactions.get((req.params as { id: string }).id));

  app.post('/api/transactions', { config: access('data:write') }, async (req, reply) =>
    reply.status(201).send(await transactions.create(actorOf(req), createSchema.parse(req.body)))
  );

  // 编辑：全部字段整体提交（与新增同一套校验）；附件的增删走附件接口
  app.patch('/api/transactions/:id', { config: access('data:write') }, async (req) => {
    const { version, ...input } = updateSchema.parse(req.body);
    return transactions.update(actorOf(req), (req.params as { id: string }).id, input, version);
  });

  // 删除：物理删除（分录、附件一并删除），写审计
  app.delete('/api/transactions/:id', { config: access('data:write') }, async (req) => {
    await transactions.remove(actorOf(req), (req.params as { id: string }).id, versionFrom(req.query));
    return { ok: true };
  });
}
