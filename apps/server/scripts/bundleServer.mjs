/**
 * 后端 esbuild 打包（纯 JS，没有原生模块）：src/main.ts → <outDir>/server.cjs。
 * 被两处使用：
 *   - scripts/bundle.mjs        桌面 sidecar 打包（输出到 src-tauri/server-dist，并复制便携 Node）
 *   - scripts/bundle-docker.mjs 容器镜像打包（输出到 apps/server/dist-docker，不需要 Rust / Node 运行时拷贝）
 *
 * pg 是纯 JS 实现；可选的 pg-native 绑定不使用，标为 external 避免打包报错。
 * embedded-postgres 只在开发 / 测试里通过动态 import 使用（src/db/embedded.ts），生产入口 main.ts 不会引用到它。
 * @aws-sdk/client-s3 是纯 JS，会被直接打进 server.cjs。
 */
import { build } from 'esbuild';
import { mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const serverRoot = resolve(here, '..');
export const repoRoot = resolve(serverRoot, '../..');

export async function bundleServer(outDir) {
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  await build({
    entryPoints: [join(serverRoot, 'src/main.ts')],
    outfile: join(outDir, 'server.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    external: ['pg-native', 'embedded-postgres'],
    sourcemap: false,
    minify: false,
    logLevel: 'info'
  });
}