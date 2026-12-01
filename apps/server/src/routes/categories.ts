import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../app';
import { access, actorOf } from '../auth/plugin';
import { versionFrom } from './versioned';

const createSchema = z.object({
  name: z.string().trim().min(1).max(30),
  kind: z.enum(['income', 'expense']),
  parentId: z.string().nullable().optional()
});

const updateSchema = z.object({ name: z.string().trim().min(1).max(30), version: z.number().int() });

export function registerCategoryRoutes(app: FastifyInstance, { categories }: Services): void {
  app.get('/api/categories', { config: access('data:read') }, async () => categories.list());
  app.post('/api/categories', { config: access('data:write') }, async (req, reply) =>
    reply.status(201).send(await categories.create(actorOf(req), createSchema.parse(req.body)))
  );
  app.patch('/api/categories/:id', { config: access('data:write') }, async (req) => {
    const { version, ...input } = updateSchema.parse(req.body);
    return categories.update(actorOf(req), (req.params as { id: string }).id, input, version);
  });
  /** 归档式删除：已使用的流水改挂内置兜底分类 */
  app.delete('/api/categories/:id', { config: access('data:write') }, async (req) =>
    categories.remove(actorOf(req), (req.params as { id: string }).id, versionFrom(req.query))
  );
}
