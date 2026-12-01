import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { PROJECT_AREAS } from '@fm/shared';
import type { Services } from '../app';

/** 区域：仅甘肃电信 / 安徽铁通（区域本身不可维护，这里维护的是区域下的地市） */
const areaSchema = z.enum(PROJECT_AREAS, { message: `区域只能是：${PROJECT_AREAS.join('、')}` });

const createSchema = z.object({ area: areaSchema, name: z.string().trim().min(1).max(50) });
const updateSchema = z.object({ name: z.string().trim().min(1).max(50) });

export function registerRegionRoutes(app: FastifyInstance, { regions }: Services): void {
  /** 地市字典；?area= 只取某个区域的 */
  app.get('/api/regions', async (req) => {
    const q = z.object({ area: areaSchema.optional() }).parse(req.query);
    return regions.list(q.area);
  });
  app.post('/api/regions', async (req, reply) => reply.status(201).send(await regions.create(createSchema.parse(req.body))));
  /** 重命名：同步更新同区域下使用该地市的项目 */
  app.patch('/api/regions/:id', async (req) => regions.update((req.params as { id: string }).id, updateSchema.parse(req.body)));
  /** 归档式删除：项目上已有的地市文本不变 */
  app.delete('/api/regions/:id', async (req) => regions.remove((req.params as { id: string }).id));
}
