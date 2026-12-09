import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_RESTORE_UPLOAD_BYTES } from './services/restoreService';
import { SERVER_TIMEOUTS } from './hardening';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf8').replace(/\r\n/g, '\n');

/** 取出 nginx 配置里某个 location 块的内容（只支持本文件里这种不嵌套的块） */
function locationBlock(conf: string, header: string): string {
  const start = conf.indexOf(header);
  if (start < 0) throw new Error(`找不到 ${header}`);
  const open = conf.indexOf('{', start);
  const close = conf.indexOf('\n    }', open);
  return conf.slice(open + 1, close);
}
/** 一行行的指令，去掉注释与空行，便于比较 */
const directives = (block: string) =>
  block
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));

describe('Nginx 配置（deploy/）与后端设置保持一致', () => {
  const tpl = read('deploy/nginx.conf.template');
  const proxy = read('deploy/fm-proxy.conf');
  const upload = locationBlock(tpl, 'location = /api/backups/restore/upload');

  it('恢复上传路径内联的代理设置与 fm-proxy.conf 完全一致，唯一区别是 proxy_request_buffering off', () => {
    // nginx 不允许在 include 之后覆盖 proxy_request_buffering，所以上传路径单独写了一份代理设置；
    // 这里守住它不会和公共的 fm-proxy.conf 漂移（改 fm-proxy.conf 的头 / 超时 / upstream 时必须同步改上传路径）。
    const common = directives(proxy);
    const inlined = directives(upload).filter((d) => !/^(limit_req|client_max_body_size)\b/.test(d));
    const withoutBuffering = (ds: string[]) => ds.filter((d) => !d.startsWith('proxy_request_buffering'));
    expect(withoutBuffering(inlined)).toEqual(withoutBuffering(common));
    expect(inlined).toContain('proxy_request_buffering off;');
    expect(common).toContain('proxy_request_buffering on;');
  });

  it('上传路径的请求体上限 ≥ 后端上限（否则 nginx 先 413，页面看到的是 HTML 错误页），但只放宽这一个精确路径', () => {
    const m = /client_max_body_size\s+(\d+)m;/.exec(upload);
    expect(m).not.toBeNull();
    expect(Number(m![1]) * 1024 * 1024).toBeGreaterThanOrEqual(MAX_RESTORE_UPLOAD_BYTES);
    // 其余位置仍是 server 级的 25m
    const serverLevel = /^\s{4}client_max_body_size\s+(\d+)m;/m.exec(tpl);
    expect(serverLevel?.[1]).toBe('25');
    expect(tpl.match(/client_max_body_size/g)).toHaveLength(2);
    // 必须是精确匹配（=），不能是前缀匹配把整个 /api/backups/ 都放宽
    expect(tpl).toContain('location = /api/backups/restore/upload');
  });

  it('上传路径的代理读写超时小于后端 requestTimeout（Node 的全局设置，不能按路径放宽）', () => {
    for (const key of ['proxy_read_timeout', 'proxy_send_timeout']) {
      const m = new RegExp(`${key}\\s+(\\d+)s;`).exec(upload);
      expect(m, key).not.toBeNull();
      expect(Number(m![1]) * 1000, key).toBeLessThan(SERVER_TIMEOUTS.requestTimeout);
    }
  });

  it('上传路径仍受限流保护', () => {
    expect(upload).toMatch(/limit_req\s+zone=fm_api/);
  });
});

describe('单机内置 HTTPS 模板（deploy/nginx-https.conf.template）', () => {
  const https = read('deploy/nginx-https.conf.template');
  const proxy = read('deploy/fm-proxy.conf');
  const upload = locationBlock(https, 'location = /api/backups/restore/upload');

  it('没有可信代理：不能采信客户端发来的 X-Forwarded-* / real_ip（否则任何人都能伪造来源 IP / 协议）', () => {
    const code = directives(https).join('\n');
    expect(code).not.toMatch(/set_real_ip_from/);
    expect(code).not.toMatch(/real_ip_header/);
    expect(code).not.toMatch(/\$http_x_forwarded/);
  });

  it('传给后端的协议只取 $scheme，HSTS 只在 https 下发', () => {
    expect(https).toMatch(/map \$scheme \$fm_proto\s*\{\s*default \$scheme;/);
    expect(https).toMatch(/map \$scheme \$fm_hsts\s*\{\s*default "";\s*https\s+"max-age=\d+";/);
  });

  it('只启用 TLS 1.2 / 1.3，不使用 session ticket', () => {
    expect(https).toMatch(/ssl_protocols TLSv1\.2 TLSv1\.3;/);
    expect(https).toMatch(/ssl_session_tickets off;/);
  });

  it('80 端口只跳转到固定主域名（不拼 $host，避免开放重定向），健康检查不跳转', () => {
    expect(https).toContain('return 301 https://${FM_PRIMARY_HOST}$request_uri;');
    expect(https).not.toMatch(/return 301 https:\/\/\$host/);
    expect(https).toContain('location = /healthz');
  });

  it('未知域名 / 直接用 IP 访问 443 不提供站点内容', () => {
    expect(https).toMatch(/listen 443 ssl default_server;[\s\S]*?return 444;/);
  });

  it('上传路径的代理设置与 fm-proxy.conf 一致（唯一区别是 proxy_request_buffering off），且请求体上限 ≥ 后端上限', () => {
    const common = directives(proxy);
    const inlined = directives(upload).filter((d) => !/^(limit_req|client_max_body_size)\b/.test(d));
    const withoutBuffering = (ds: string[]) => ds.filter((d) => !d.startsWith('proxy_request_buffering'));
    expect(withoutBuffering(inlined)).toEqual(withoutBuffering(common));
    expect(inlined).toContain('proxy_request_buffering off;');
    const m = /client_max_body_size\s+(\d+)m;/.exec(upload);
    expect(Number(m![1]) * 1024 * 1024).toBeGreaterThanOrEqual(MAX_RESTORE_UPLOAD_BYTES);
    expect(https.match(/client_max_body_size/g)).toHaveLength(2);
  });

  it('每个写了 add_header 的 location 都 include 了安全头片段（nginx 的 add_header 不跨层继承）', () => {
    for (const header of ['location /assets/', 'location = /index.html']) {
      expect(locationBlock(https, header), header).toContain('include /etc/nginx/fm-security-headers.conf;');
    }
  });

  it('证书路径与 compose 叠加文件的挂载一致，且证书目录只读、不进仓库', () => {
    const compose = read('docker-compose.https.yml');
    expect(https).toContain('/etc/nginx/certs/fullchain.pem');
    expect(https).toContain('/etc/nginx/certs/privkey.pem');
    expect(compose).toContain('./certs:/etc/nginx/certs:ro');
    expect(compose).toContain('./deploy/nginx-https.conf.template:/etc/nginx/templates/default.conf.template:ro');
    expect(compose).toContain('"443:443"');
    expect(read('.gitignore')).toMatch(/^certs\/$/m);
    expect(read('.gitignore')).toMatch(/^\*\.pem$/m);
    expect(read('.gitignore')).toMatch(/^\*\.key$/m);
  });
});
