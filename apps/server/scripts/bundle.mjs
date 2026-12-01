/**
 * 把后端打包成单个可运行文件（纯 JS，没有原生模块依赖）：
 *   apps/desktop/src-tauri/server-dist/server.cjs     esbuild 单文件产物（含全部依赖，包括 pg）
 *   apps/desktop/src-tauri/binaries/node-<target-triple>.exe   便携 Node 运行时（sidecar，仅桌面单机版使用）
 *
 * 迁移到 PostgreSQL 之后，后端不再有原生模块（原来的 better-sqlite3 及其 .node 二进制、bindings 依赖都不再需要），
 * 所以打包只剩一步 esbuild。后端运行时必须提供环境变量 DATABASE_URL（PostgreSQL 连接串）。
 *
 * 注意：Tauri 桌面壳目前仍按「本机 sidecar」方式启动后端（见 src-tauri/src/lib.rs），那是单机时代的做法；
 * 多用户上线后桌面端应改为连接远程服务器，不再随包分发后端（改造计划第四期）。
 *
 * 用法：npm run bundle -w @fm/server
 */
import { execSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bundleServer, repoRoot } from './bundleServer.mjs';

const tauriDir = join(repoRoot, 'apps/desktop/src-tauri');
const outDir = join(tauriDir, 'server-dist');
const binDir = join(tauriDir, 'binaries');

mkdirSync(binDir, { recursive: true });

// 1) esbuild 打包业务代码（公共逻辑见 bundleServer.mjs，容器镜像打包也复用它）
await bundleServer(outDir);

// 2) 便携 Node 运行时作为 sidecar，命名需带 target triple（Tauri 约定）
const triple = execSync('rustc --print host-tuple').toString().trim();
const ext = process.platform === 'win32' ? '.exe' : '';
copyFileSync(process.execPath, join(binDir, `node-${triple}${ext}`));

writeFileSync(join(outDir, 'BUILD_INFO.json'), JSON.stringify({ node: process.version, triple, builtAt: new Date().toISOString() }, null, 2));
console.log(`\n后端打包完成: ${outDir}`);
console.log(`Node 运行时: ${join(binDir, `node-${triple}${ext}`)} (${process.version})`);
