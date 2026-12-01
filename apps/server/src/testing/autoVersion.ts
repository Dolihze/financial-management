import type { InjectOptions, LightMyRequestResponse } from 'fastify';

type Inject = (o: InjectOptions) => Promise<LightMyRequestResponse>;

/**
 * 测试脚手架：既有的几百个业务用例不关心乐观锁，但接口现在要求带 version。
 * 这里在测试用的 inject 包装里，为「缺少 version 的写请求」按服务器当前值补上 version；
 * 请求里已经显式带了 version（锁定用例）则原样发送，不做任何改动。
 *
 * 仅用于测试（src/testing/），生产代码不存在这种「缺省补全」——生产接口缺 version 一律 400。
 */

/** 需要 version 的写接口：[方法, URL 正则, 取实体的 GET 路径, version 放在哪里] */
/** 实体不存在时的占位 version：只为让请求通过入参校验，服务层随后会按 id 返回 404 */
const PLACEHOLDER = 1;

const RULES: Array<{ method: string; re: RegExp; entity: (m: RegExpMatchArray) => string; where: 'body' | 'query' }> = [
  { method: 'PATCH', re: /^\/api\/accounts\/([^/?]+)$/, entity: (m) => `/api/accounts/${m[1]}`, where: 'body' },
  { method: 'POST', re: /^\/api\/accounts\/([^/?]+)\/archive$/, entity: (m) => `/api/accounts/${m[1]}`, where: 'body' },
  { method: 'PATCH', re: /^\/api\/transactions\/([^/?]+)$/, entity: (m) => `/api/transactions/${m[1]}`, where: 'body' },
  { method: 'DELETE', re: /^\/api\/transactions\/([^/?]+)$/, entity: (m) => `/api/transactions/${m[1]}`, where: 'query' },
  { method: 'PATCH', re: /^\/api\/batches\/([^/?]+)$/, entity: (m) => `/api/batches/${m[1]}`, where: 'body' },
  { method: 'POST', re: /^\/api\/batches\/([^/?]+)\/(archive|unseal)$/, entity: (m) => `/api/batches/${m[1]}`, where: 'body' },
  { method: 'PATCH', re: /^\/api\/contracts\/([^/?]+)$/, entity: (m) => `/api/contracts/${m[1]}`, where: 'body' },
  { method: 'POST', re: /^\/api\/contracts\/([^/?]+)\/archive$/, entity: (m) => `/api/contracts/${m[1]}`, where: 'body' },
  { method: 'PATCH', re: /^\/api\/projects\/([^/?]+)$/, entity: (m) => `/api/projects/${m[1]}`, where: 'body' },
  { method: 'POST', re: /^\/api\/projects\/([^/?]+)\/archive$/, entity: (m) => `/api/projects/${m[1]}`, where: 'body' }
];

export async function autoVersion(inject: Inject, token: string, o: InjectOptions): Promise<InjectOptions> {
  const method = String(o.method ?? 'GET').toUpperCase();
  const url = typeof o.url === 'string' ? o.url : String(o.url ?? '');
  const path = url.split('?')[0]!;
  const auth = { authorization: `Bearer ${token}` };

  const getVersion = async (getPath: string): Promise<number> => {
    const r = await inject({ method: 'GET', url: getPath, headers: auth });
    if (r.statusCode !== 200) return PLACEHOLDER; // 实体不存在：给占位 version，让服务自己返回 404（而不是校验层先返回 400）
    return (r.json() as { version?: number }).version ?? PLACEHOLDER;
  };

  // 存档：{ batchIds: [...] } -> { batches: [{ id, version }] }
  if (method === 'POST' && path === '/api/batches/seal') {
    const body = (o.payload ?? {}) as { batchIds?: string[]; batches?: unknown };
    if (body.batches !== undefined || !Array.isArray(body.batchIds)) return o;
    const batches: Array<{ id: string; version: number }> = [];
    for (const id of body.batchIds) {
      batches.push({ id, version: await getVersion(`/api/batches/${id}`) });
    }
    return { ...o, payload: { batches } };
  }

  // 批量重算：items 里每项补 version
  if (method === 'POST' && path === '/api/projects/batch-recalc') {
    const body = (o.payload ?? {}) as { items?: Array<{ id: string; version?: number }> };
    if (!Array.isArray(body.items)) return o;
    const items = [];
    for (const it of body.items) {
      items.push(it.version !== undefined ? it : { ...it, version: await getVersion(`/api/projects/${it.id}`) });
    }
    return { ...o, payload: { ...body, items } };
  }

  for (const rule of RULES) {
    if (rule.method !== method) continue;
    const m = path.match(rule.re);
    if (!m) continue;
    if (rule.where === 'query') {
      if (/[?&]version=/.test(url)) return o;
      const v = await getVersion(rule.entity(m));
      return { ...o, url: `${url}${url.includes('?') ? '&' : '?'}version=${v}` };
    }
    const body = (o.payload ?? {}) as Record<string, unknown>;
    if (typeof body !== 'object' || body === null || body.version !== undefined) return o;
    return { ...o, payload: { ...body, version: await getVersion(rule.entity(m)) } };
  }

  // 分类 / 往来单位没有单条 GET：从列表里找
  const cat = path.match(/^\/api\/(categories|counterparties)\/([^/?]+)$/);
  if (cat && (method === 'PATCH' || method === 'DELETE')) {
    const wherePart = method === 'DELETE' ? 'query' : 'body';
    if (wherePart === 'query' ? /[?&]version=/.test(url) : (o.payload as { version?: number } | undefined)?.version !== undefined) return o;
    const list = await inject({ method: 'GET', url: `/api/${cat[1]}`, headers: auth });
    const hit = (list.json() as Array<{ id: string; version: number }>).find((x) => x.id === cat[2]);
    const ver = hit?.version ?? PLACEHOLDER;
    return wherePart === 'query'
      ? { ...o, url: `${url}${url.includes('?') ? '&' : '?'}version=${ver}` }
      : { ...o, payload: { ...((o.payload ?? {}) as object), version: ver } };
  }

  return o;
}
