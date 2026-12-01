/**
 * 容器镜像用的后端打包：只生成 server.cjs（纯 JS），不拷贝便携 Node、不依赖 Rust。
 * 用法：npm run bundle:docker -w @fm/server  →  apps/server/dist-docker/server.cjs
 */
import { join } from 'node:path';
import { bundleServer, serverRoot } from './bundleServer.mjs';

const outDir = join(serverRoot, 'dist-docker');
await bundleServer(outDir);
console.log(`\n容器用后端打包完成: ${join(outDir, 'server.cjs')}`);