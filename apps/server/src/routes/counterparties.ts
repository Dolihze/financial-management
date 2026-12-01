import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Services } from '../app';
import { access, actorOf } from '../auth/plugin';
import { versionFrom } from './versioned';

const bodySchema = z.object({ name: z.string().trim().min(1).max(100) });
const updateSchema = bodySchema.extend({ version: z.number().int() });

export function registerCounterpartyRoutes(app: FastifyInstance, { counterparties }: Services): void {
  app.get('/api/counterparties', { config: access('data:read') }, async () => counterparties.list());
  app.post('/api/counterparties', { config: access('data:write') }, async (req, reply) =>
    reply.status(201).send(await counterparties.create(actorOf(req), bodySchema.parse(req.body)))
  );
  app.patch('/api/counterparties/:id', { config: access('data:write') }, async (req) => {
    const { version, ...input } = updateSchema.parse(req.body);
    return counterparties.update(actorOf(req), (req.params as { id: string }).id, input, version);
  });
  /** 归档式删除：关联流水解除关联但保留名称快照 */
  app.delete('/api/counterparties/:id', { config: access('data:write') }, async (req) =>
    counterparties.remove(actorOf(req), (req.params as { id: string }).id, versionFrom(req.query))
  );
}
