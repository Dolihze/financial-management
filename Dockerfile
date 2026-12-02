# 后端容器镜像（单镜像）。构建上下文是仓库根目录：docker build -t fm-server .
#
# 阶段一：安装依赖并用 esbuild 打成单个纯 JS 文件 server.cjs（不依赖 Rust / Tauri，也不拷贝 Node 运行时）
FROM node:24-slim AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/desktop/package.json apps/desktop/
# 只装后端需要的工作区（不装前端 / Tauri 依赖）；脚本一律不执行，打包不需要原生模块
RUN npm ci --workspace @fm/server --workspace @fm/shared --include-workspace-root --ignore-scripts
COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/server apps/server
RUN npm run bundle:docker -w @fm/server

# 阶段二：只带 server.cjs 的运行镜像，非 root 运行
FROM node:24-slim
ENV NODE_ENV=production \
    FM_HOST=0.0.0.0 \
    FM_PORT=17890
WORKDIR /app
COPY --from=build /repo/apps/server/dist-docker/server.cjs ./server.cjs
# 本机附件目录（仅在没配置 FM_OSS_* 时使用）与备份目录（单机部署，管理员页面读取备份）：预先创建并授权给 node 用户，
# 这样挂载命名卷时目录归属正确、可写
RUN mkdir -p /data/attachments /data/backups && chown -R node:node /data
USER node
EXPOSE 17890
# 存活探针：用 node 自带的 fetch（不依赖 curl）探 /api/health。它不查库——数据库抖动不应让容器被判不健康而重启；
# 是否就绪（数据库可连）看 /api/ready，由 compose / 负载均衡 / 监控使用
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.FM_PORT||17890)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.cjs"]