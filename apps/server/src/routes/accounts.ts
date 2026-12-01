import type { FastifyInstance } from 'fastify';
import { ACCOUNT_TYPES } from '@fm/shared';
import { z } from 'zod';
import type { Services } from '../app';
import { access, actorOf } from '../auth/plugin';
import { versionOnly } from './versioned';

const createSchema = z.object({
  name: z.string().trim().min(1).max(50),
  type: z.enum(ACCOUNT_TYPES),
  openingBalance: z.number().int().default(0),
  openedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '新建日期格式应为 YYYY-MM-DD').optional(),
  currency: z.string().default('CNY'),
  bankName: z.string().trim().max(100).default(''),
  accountNo: z.string().trim().max(50).default(''),
  note: z.string().max(200).default('')
});

// 不含 openingBalance / openedOn：期初余额与新建日期建账后不可修改（未知字段会被 zod 忽略）
const updateSchema = z.object({
  version: z.number().int(),
  name: z.string().trim().min(1).max(50).optional(),
  type: z.enum(ACCOUNT_TYPES).optional(),
  bankName: z.string().trim().max(100).optional(),
  accountNo: z.string().trim().max(50).optional(),
  note: z.string().max(200).optional()
});

export function registerAccountRoutes(app: FastifyInstance, { accounts }: Services): void {
  app.get('/api/accounts', { config: access('data:read') }, async (req) => {
    const { includeArchived } = z.object({ includeArchived: z.coerce.boolean().optional() }).parse(req.query);
    return accounts.list(includeArchived ?? false);
  });

  app.get('/api/accounts/:id', { config: access('data:read') }, async (req) => accounts.get((req.params as { id: string }).id));

  app.post('/api/accounts', { config: access('data:write') }, async (req, reply) => {
    const created = await accounts.create(actorOf(req), createSchema.parse(req.body));
    return reply.status(201).send(created);
  });

  app.patch('/api/accounts/:id', { config: access('data:write') }, async (req) => {
    const { version, ...patch } = updateSchema.parse(req.body);
    return accounts.update(actorOf(req), (req.params as { id: string }).id, patch, version);
  });

  app.post('/api/accounts/:id/archive', { config: access('data:write') }, async (req) =>
    accounts.archive(actorOf(req), (req.params as { id: string }).id, versionOnly(req.body))
  );
}
