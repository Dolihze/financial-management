# 财务管理（Financial Management）

公司财务管理系统（Web + 桌面端，多用户同时登录，服务端部署在云上）。目标：记账、Excel 导入、公司账目总览、公司余额，并能追踪**每一笔钱在哪个账户**。

**技术栈**：Tauri 2 + Vue 3 + Element Plus + Pinia ｜ 后端 Node.js (Fastify) + PostgreSQL ｜ npm workspaces monorepo

> **多用户改造进度**：第一期（SQLite → PostgreSQL）、第二期（用户 / 角色 / 登录、审计记录操作人、乐观锁）、第三期（附件对象存储、后端容器化）、第四期（Web 与桌面端都改为连接远程服务器）、第五期（上线加固：CORS 白名单、登录限流、请求层加固、探针与优雅关闭、HTTPS 部署形态、备份恢复）代码侧均已完成；**上线前还有一份必须由你在云上完成的清单，见「上线检查清单」**。

## 目录结构

```
financial-management/
├─ packages/shared/        前后端共享：领域类型、金额工具（整数分）
├─ apps/server/            Node.js 后端（Fastify + pg / PostgreSQL）
│  ├─ src/db/              数据库连接池 + 事务封装 + 迁移（只追加新版本，已有库自动升级，详见 AGENTS.md）
│  ├─ src/services/        业务逻辑（账户/分类/交易/导入/总览），全部异步
│  ├─ src/routes/          HTTP 路由 + zod 校验
│  ├─ src/testing/         测试基础设施（共享嵌入式 PG、每个用例独立 schema、并发竞态钩子）
│  └─ scripts/             bundle-docker.mjs 容器打包 / dev-server.ts、dev-pg.ts 开发用本地 PG / seed.ts 演示数据
└─ apps/desktop/           Vue3 前端 + Tauri 壳
   ├─ src/                 views / stores / api
   └─ src-tauri/           Rust：窗口 + 附件「系统打开 / 另存为」（不再启动后端）
```

## 架构

```
 浏览器 (Web)  ─┐                    ┌─────────────────────────────────────────┐
                ├─ HTTPS ──────────▶ │ Nginx（web 容器）                        │
 Tauri 桌面端 ──┘  同一个域名         │  /      静态前端                         │
                                      │  /api/  反向代理 ───▶ Node.js + Fastify  │
                                      └──────────────────────────┬──────────────┘
                                                      DATABASE_URL │   FM_OSS_*
                                              ┌───────────────────▼──┐  ┌────────────────┐
                                              │ PostgreSQL（云 RDS）  │  │ 阿里云 OSS 私有桶│
                                              └──────────────────────┘  └────────────────┘
```

- 桌面端（Tauri）和 Web 是**同一套前端**，都是纯客户端，只通过 `src/api/` 访问后端；桌面壳不再随包启动后端（原 sidecar、Job Object、随机端口、后端日志均已移除），只保留窗口与附件「用系统程序打开 / 另存为」。
- **服务器地址**（`src/api/serverUrl.ts`，按优先级）：① 构建时 `VITE_API_BASE`（临时覆盖，联调用）② 开发环境固定 `http://127.0.0.1:17890` ③ Web 生产版：**同源**（空串，由 Nginx 把 `/api` 转给后端）④ 桌面生产版：写死的正式服务器 `PROD_SERVER_URL`（`https://www.hfqx.tech`），**用户不能修改、也不需要填写**，永远不会回退到本机。
- **Web 与 API 同域**：静态站与 `/api` 在同一个域名下（`Dockerfile.web` + `deploy/nginx.conf.template`），所以 Web 不需要 CORS，refresh Cookie 的 `SameSite=Strict` 照常可用。桌面端跨源访问同一个 API 域名（Tauri 的 Origin 是 `http://tauri.localhost`，非 Windows 为 `tauri://localhost`），**后端 CORS 是白名单（`apps/server/src/cors.ts`）：内置放行这两个 Tauri 来源，额外来源（如测试域名）用 `FM_CORS_ORIGINS` 配置，绝不反射任意来源**。
- **开发版端口**：后端固定 `17890`（`npm run dev` 的 wait-on 依赖它），前端 `1420`。
- 后端默认只监听 `127.0.0.1`；容器 / 云服务器部署通过环境变量 `FM_HOST=0.0.0.0` 对外监听。**HTTPS 在云负载均衡（阿里云 SLB / ALB）终止**，web 容器只监听 80，上线必须设 `FM_COOKIE_SECURE=1`；在反向代理后面还要设 `FM_TRUST_PROXY=1`（让后端取到真实客户端 IP；**没有代理时必须保持关闭**）。
- **数据库**：PostgreSQL，连接串来自环境变量 `DATABASE_URL`（`postgres://用户:密码@主机:5432/库名`），缺失或格式错误后端拒绝启动。
  - 开发：`npm run dev` 自动在本机拉起**嵌入式 PostgreSQL**（`embedded-postgres`，npm 安装即可，不用单独装 PG），监听 `127.0.0.1:54329`，数据在 `%APPDATA%\financial-management\pgdata`（重启后保留），里面有开发库 `financial_management` 和演示库 `financial_management_demo` 两个互不影响的库。若设置了 `DATABASE_URL`，开发脚本就直接用它、不再启动嵌入式 PG。
  - 生产：连接托管的 PostgreSQL（如阿里云 RDS），在云控制台开启自动备份与时间点恢复（PITR）；另有 `pg_dump` 逻辑备份脚本与恢复演练，见 [docs/backup-restore.md](docs/backup-restore.md)。审计日志永不删除。
- **附件（流水 / 批次的相关文件）**：库里只存元数据与 `stored_name`（对象键），文件本体经 `BlobStore` 抽象（`services/blobStore.ts`）读写：
  - 生产：**阿里云 OSS**（S3 兼容协议，`@aws-sdk/client-s3`，纯 JS），配置 `FM_OSS_*` 环境变量启用，见下文「部署」。
  - 开发 / 单机：未配置 `FM_OSS_*` 时回退本机目录 `<数据目录>\attachments\`（可用 `FM_ATTACHMENTS_DIR` 覆盖）；**多实例部署必须使用 OSS**，否则不同实例看不到彼此的文件。
  - 上传由后端中转（multipart，先写存储、再事务写元数据，失败回收对象）；下载由后端代理（每次都经过登录与权限校验，停用用户立即失效），**不使用预签名 URL，桶保持私有**。删除流水时在事务提交后尽力清理对象，清理失败只记日志，不影响删除结果。

## 用户、角色与登录

- **角色**：只有两个——**管理员**（`admin`：全部业务功能 + 用户管理 + 操作日志）与**用户**（`user`：全部业务功能，不能管理用户、不能看操作日志）。角色到权限点的映射只在 `@fm/shared` 的 `ROLE_PERMISSIONS` 一处。
- **登录**：用户名 + 密码（Node 内置 scrypt 哈希，≥8 位且含字母和数字）；连续输错 5 次锁 15 分钟；同一账号最多 5 个在线会话，超出挤掉最早的。
- **令牌**：access token（JWT，15 分钟，仅内存）+ refresh token（30 天，每次刷新轮换，库里只存哈希；旧 token 重放 = 整条会话作废）。refresh token **二选一交付**：Web 只放 `HttpOnly` Cookie（响应体里没有）；桌面端登录时声明 `returnRefreshToken`，只在响应体里取、由前端存本机 localStorage，**后端不再给桌面端下发 Cookie**。停用用户 / 改角色 / 改密码 / 登出会让登录**立即**失效（每个请求都校验会话）。
- **首个管理员**：后端启动时若用户表为空，用环境变量 `FM_BOOTSTRAP_ADMIN_USER` / `FM_BOOTSTRAP_ADMIN_PASSWORD` 创建一次；`FM_JWT_SECRET`（≥32 字节随机串）必须配置，缺失或太短后端拒绝启动。开发环境（`npm run dev`）自动注入开发密钥并创建 `admin` / `Admin12345`。
- **审计**：每次写操作记录操作人（`audit_log.actor_id / actor_name`），管理员可在「设置 → 操作日志」查看。
- **乐观锁**：所有修改 / 归档 / 删除请求都必须带打开页面时拿到的 `version`（PATCH 与 POST 的请求体里，DELETE 在查询参数 `?version=N`），缺失 400；别人先改过则 409 `VERSION_CONFLICT`，前端提示并刷新。
## 部署（容器 + 托管 PostgreSQL + 阿里云 OSS）

仓库根提供 `Dockerfile`、`docker-compose.yml`、`.env.example`。密钥只通过环境变量传入，不进镜像也不进仓库（`.env` 已在 `.gitignore`）。

```powershell
copy .env.example .env          # 填写 DATABASE_URL / FM_JWT_SECRET / FM_OSS_* 等
docker compose up -d --build    # 构建并启动 后端 + web（Nginx）；访问 http://127.0.0.1:8080，后端不映射宿主机端口
# 本地联调（不连云，额外起 PostgreSQL + MinIO）：docker compose --profile local up -d --build，.env 填法见 docker-compose.yml 顶部注释
```

- **单台服务器部署（数据库装在同一台机器，含每日自动备份）**：用 `docker-compose.prod.yml` 叠加 `docker-compose.yml`，不需要 RDS。逐步照做的手册（购买服务器、国内 Docker 镜像源与加速器、`.env` 填写、启动、备份、恢复、日常维护命令、常见问题）见 [docs/deploy-single-server.md](docs/deploy-single-server.md)。启动命令：`docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build`。管理员可在网页「设置 → 数据库备份」查看备份、一键请求立即备份、下载到本机，也可以在页面上**恢复**：服务器上已有的备份，或上传本机下载的备份（带二次确认；恢复是「换库」，先自动做还原点、旧库保留、失败自动回滚，详见手册「六、恢复」）。备份与恢复都由 backup 容器完成，后端只读写共享备份卷。
- **Web 镜像**（`Dockerfile.web`）：构建前端静态站，Nginx 在同一域名下托管并把 `/api/` 反代给后端（上传限制与后端 20MB 对齐，`assets` 长缓存、`index.html` 不缓存）。**HTTPS 在云负载均衡终止**，本容器只监听 80；Nginx 只信任 `FM_REAL_IP_FROM` 网段传来的 `X-Forwarded-For / X-Forwarded-Proto`（直连的攻击者无法伪造来源 IP 或协议），HSTS 仅在原始请求是 https 时下发；自带 Web 版 CSP、`Permissions-Policy` 等安全头，并按 IP 限流（登录类 30r/m，其余 API 30r/s）。
- **后端镜像**（`Dockerfile`）：多阶段构建，`npm run bundle:docker -w @fm/server` 把后端打成单个纯 JS 的 `server.cjs`（不依赖 Rust / Tauri），运行镜像 `node:24-slim`、非 root、`HEALTHCHECK` 探活 `/api/health`。
- **环境变量**：

  | 变量 | 必填 | 说明 |
  |---|---|---|
  | `DATABASE_URL` | 是 | 托管 PostgreSQL（如阿里云 RDS）连接串；RDS 白名单放行运行容器的机器 |
  | `FM_JWT_SECRET` | 是 | 至少 32 字节随机串 |
  | `FM_BOOTSTRAP_ADMIN_USER / _PASSWORD` | 首次 | 用户表为空时创建首个管理员 |
  | `FM_OSS_BUCKET / FM_OSS_REGION / FM_OSS_ACCESS_KEY_ID / FM_OSS_ACCESS_KEY_SECRET` | 启用 OSS 时四项必填 | 全不设 = 本机目录；**只配一部分后端拒绝启动**并指出缺哪几项 |
  | `FM_OSS_ENDPOINT` | 否 | 默认 `https://<region>.aliyuncs.com`；ECS 与桶同地域可填内网端点（`https://oss-cn-hangzhou-internal.aliyuncs.com`）免流量费 |
  | `FM_OSS_PREFIX` | 否 | 对象键前缀（如 `fm-prod/`），一个桶多环境 |
  | `FM_OSS_FORCE_PATH_STYLE` | 否 | 路径风格寻址，`1` 启用；阿里云 OSS 不要设，MinIO 联调设 `1` |
  | `FM_COOKIE_SECURE` | 上线时 | 有 HTTPS 之后设 `1` |
  | `FM_TRUST_PROXY` | 在反向代理后面时 | 设 `1` 才采信 `X-Forwarded-*`（compose 里已为后端开启）；无代理时保持关闭 |
  | `FM_CORS_ORIGINS` | 否 | 额外允许的跨域来源（逗号分隔，如测试域名；不允许通配符）。Tauri 桌面端来源已内置放行，Web 与 API 同域本身不需要 CORS |
  | `FM_REAL_IP_FROM` | 上线时 | web 容器信任的云负载均衡网段（CIDR，默认 `172.16.0.0/12`），上线按 SLB / ALB 实际网段收紧 |

- **OSS 桶要求**：私有读写；开启服务端加密（SSE-OSS）；建议开启版本控制 / 防误删；使用 RAM 子账号，只授予该桶的 `oss:PutObject`、`oss:GetObject`、`oss:DeleteObject`（以及按前缀限定的资源范围），不要用主账号密钥。
- **探针**：`/api/health` 是存活探针（不查库，数据库抖动不会让容器被重启）；`/api/ready` 是就绪探针（`SELECT 1`，2 秒超时，不可用返回 503 且不泄露细节），compose 里 web 等后端就绪才启动。
- **优雅关闭**：收到 SIGTERM 后停止收新请求、等在途请求完成、关闭连接池，30 秒兜底强制退出（小于 compose 的 40 秒 `stop_grace_period`）；未处理的异常 / Promise 拒绝会记日志后优雅退出，由 `restart: unless-stopped` 拉起。
- **登录防护**：登录 / 刷新按 IP 限流（默认每分钟 20 / 60 次，超限 429 + `Retry-After`）；连错 5 次锁 15 分钟，不存在的用户名也同样表现（防枚举）；**管理员可在「用户管理」手动解锁**（被恶意输错锁住的账号不必干等）。
- **后台维护**：每 6 小时清理「撤销或过期超过 30 天」的登录会话（咨询锁，多实例只有一个执行）；**审计日志永不删除**。
- **备份与恢复**：见 [docs/backup-restore.md](docs/backup-restore.md)；`npm run backup:drill -w @fm/server` 在本机临时库上自动演练「备份 → 恢复 → 数据核对 → 真实后端连恢复库启动」。

### 上线检查清单（代码无法替你完成，必须在云上逐项确认）

- [ ] **HTTPS**：负载均衡监听 443 并绑定证书（托管证书），80 跳转到 443；把 443 转发到 web 容器的 80；**web 容器端口不要直接暴露公网**，安全组只放行负载均衡所在网段。
- [ ] 后端设 `FM_COOKIE_SECURE=1`、`FM_TRUST_PROXY=1`；web 容器设 `FM_REAL_IP_FROM` 为负载均衡实际所在网段（不要保持默认的大网段）。
- [ ] 设置强随机的 `FM_JWT_SECRET`（≥ 32 字节）；首个管理员创建后，从 `.env` 删除 `FM_BOOTSTRAP_ADMIN_*` 并立即修改密码。
- [ ] RDS：自动备份 + 日志备份（PITR）已开启；备份保留 ≥ 14 天；删除保护已开启；白名单只放行运行容器的机器。
- [ ] OSS：桶私有、版本控制 + 防误删 + 服务端加密已开启；RAM 子账号最小权限。
- [ ] **手工演练一次**：RDS 按时间点克隆到新实例并登录抽查（记录耗时 = 真实 RTO）；OSS 误删后能找回；详见 [docs/backup-restore.md](docs/backup-restore.md) 第四节。
- [ ] 监控告警：用云监控 / SLS 对 `/api/ready`（连续失败）、容器重启次数、5xx 比例、备份脚本日志里的「失败」关键字配置告警，指定接收人。
- [ ] **桌面端真机验证**：安装包连正式域名（写死的 `PROD_SERVER_URL`），试登录、退出再登录、模板下载、附件打开、一次版本冲突提示（CSP 与 CORS 都改过，必须真机确认）。
- 本机无 Docker 时的等价自检：`npm run bundle:docker -w @fm/server` 能生成 `apps/server/dist-docker/server.cjs`，在空目录里 `node server.cjs` 能加载并校验配置。

## 核心数据规则（不要破坏）

1. **金额一律为整数分**（`number`，如 12.34 元 = `1234`），禁止浮点。转换只用 `@fm/shared` 的 `toCents/fromCents`。
2. **余额不单独存储**，实时推导。「期初余额」是建账时输入的数字，不可修改、不随流水变化。账户有「新建日期」（`account.opened_on`，不展示、不可改）：`当前余额 = 期初余额 + 新建日期当天及之后的分录之和`；早于新建日期的流水不进当前余额，而是调整表格里的「未入账金额」（`期初余额 − 早于新建日期的分录之和`，只读）——过去的收入已经入账，会减少它；过去的支出会增加它；允许为负，不拒绝。
3. **交易 = 若干分录**：收入 / 别人还企信钱 / 贷款 = 入账账户 `+amt`；支出 / 企信借给别人钱 / 还贷 = 出账账户 `-amt`；每笔交易只涉及一个账户。借款、贷款各有两个分类（`tx.sub_type`）：借款 = 企信借给别人钱（`lend`）/ 别人还企信钱（`repay_in`），贷款 = 贷款（`loan`）/ 还贷（`repay_out`）；总览「别人欠企信的」「贷款」是按往来单位统计的未还余额（还款冲减），借款/贷款都不计入收支。
4. **删除规则**：交易「删除」是物理删除（分录、附件一并删除，删除前的内容完整写入 `audit_log`）；账户只能「归档」（且余额须为 0）；所有变更写入 `audit_log`。
5. **主键全部 UUID**（文本），并带 `device_id / updated_at / version`。`version` 是乐观锁版本号（每次修改 +1，接口必须带 version，冲突 409 `VERSION_CONFLICT`）；`device_id` 列名保持不变，新数据里存的是最后操作人的用户 id；金额列是 `BIGINT`，驱动层统一把 bigint / numeric 转成 JS number（见 `src/db/database.ts`），**不要绕开它**，否则 `SUM` 等聚合会变成字符串。
6. **Excel 导入**：预览 → 提交，整批单事务；文件哈希防重复导入；行指纹防重复流水；可整批撤销。

## 环境要求

- Node.js >= 22.5（当前开发用 24）
- 只开发 / 部署 Web 与后端：不需要 Rust。构建桌面端才需要 Rust 工具链（stable）+ Windows 的 WebView2、MSVC Build Tools（Tauri 前置条件见 <https://v2.tauri.app/start/prerequisites/>）

## 常用命令

```powershell
npm install                  # 安装依赖
npm test                     # 共享包 + 后端测试
npm run typecheck            # 全部类型检查
npm run backup:drill -w @fm/server   # 备份 → 恢复 → 数据核对 演练（需要 pg_dump / pg_restore / psql 与 sh，PG_BIN 指向其目录）

# 开发：一条命令同时启动 本地 PostgreSQL + 后端(127.0.0.1:17890) + 前端(vite) + Tauri 桌面窗口（开发时桌面端连本机后端）
npm run dev
# 关闭桌面窗口 或 Ctrl+C，全部会一起退出（嵌入式 PG 若是本次拉起的也一并停止）
# 单独启动某一部分（调试用）：
#   npm run dev:server   本地 PG + 后端  http://127.0.0.1:17890（若设置了 DATABASE_URL 则直接连它）
#   npm run dev:pg -w @fm/server   仅启动开发用本地 PG（前台运行，Ctrl+C 停止；127.0.0.1:54329）
#   npm run dev:web      仅前端  http://127.0.0.1:1420（浏览器调试，不开桌面窗口）
#   npm run tauri:dev    仅桌面壳（需后端已在运行）

# 演示数据：一条命令用演示库启动（后端 + 前端 + 桌面窗口），不会碰开发库 financial_management
npm run dev:demo                          # 演示库为空时自动生成（默认约 50 笔流水、近 3 个月、4 个账户），已有数据则直接使用
npm run dev:demo -- --reset               # 先清空演示库、重新生成再启动
npm run dev:demo -- --reset --count=3000 --months=24 --seed=7
# 只生成不启动（需要本地开发 PG 已在运行）：
npm run seed -w @fm/server                # 演示库已有数据则报错，不覆盖
npm run seed -w @fm/server -- --reset
# seed 只允许写本机、库名含 demo / test 的数据库，拒绝开发库与任何远程库

# 桌面安装包（产物在 apps/desktop/src-tauri/target/release/bundle/nsis/）
npm run build                    # = tauri build，不再打包后端 / Node 运行时
# 安装包固定连正式服务器 https://www.hfqx.tech（写死在 apps/desktop/src/api/serverUrl.ts 的 PROD_SERVER_URL，
# 用户不能修改，登录页没有服务器设置）。换域名 / 换服务器时改这一处并重新打包。
# 临时联调别的服务器时，可在构建时用 VITE_API_BASE 覆盖，例如（PowerShell）：
#   $env:VITE_API_BASE = "https://test.example.com"; npm run build
# Web 版：npm run build:web（不设 VITE_API_BASE = 同源，需要由同域反向代理转发 /api，见「部署」一节的 Dockerfile.web）
```

> 测试：`npm test` 会通过 vitest 的 `globalSetup` 在本机自动启动一个**临时**嵌入式 PG（随机端口，跑完删除），每个用例使用独立 schema，互不干扰，不影响开发库。也可设置 `TEST_DATABASE_URL` 指向自备的 PG（CI 用）。首次运行要初始化数据库，多等几秒。
>
> `npm run dev` 的启动顺序：先起本地 PG 与后端 → 等 `/api/health` 就绪（首次要初始化 PG，最长等 120 秒）→ 再起 Tauri（其 `beforeDevCommand` 会启动 vite）。
> 开发版端口 17890（后端）/ 1420（前端）被占用时会启动失败，请先关掉旧的开发进程。

## API 概览

> **所有接口都要登录**（`Authorization: Bearer <access token>`，登录 / 刷新 / 登出 / 健康检查除外），并按角色校验权限（403）。**修改类接口必须带 `version`**：`PATCH` 与归档 / 取消存档类 `POST` 放在请求体 `{ ..., version }`，`DELETE` 放在查询参数 `?version=N`；缺失 400，过期 409 `VERSION_CONFLICT`。下表为简洁起见不再逐行重复。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/api/auth/login` / `refresh` / `logout` | 登录 `{username,password,returnRefreshToken?}` / 刷新（Cookie 或请求体 `refreshToken`）/ 登出（公开接口）；其余所有接口都要 `Authorization: Bearer` |
| GET / POST | `/api/auth/me` / `/api/auth/change-password` | 当前用户 / 修改自己的密码 |
| GET/POST/PATCH | `/api/users` `/api/users/:id` | 用户管理（仅管理员）：新增、改显示名 / 角色 / 启停（带 `version`）；`POST /api/users/:id/reset-password` 重置密码 |
| POST | `/api/users/:id/unlock` | 手动解锁被连续输错密码锁住的账号（仅管理员，写审计，不改密码、不踢会话） |
| GET | `/api/health` / `/api/ready` | 存活探针（不查库）/ 就绪探针（查库，不可用 503）；公开接口，不返回内部细节 |
| GET | `/api/audit` | 操作日志（仅管理员，只读；可按对象 / 操作人 / 操作 / 时间筛选） |
| GET/POST | `/api/accounts` | 账户列表（含实时余额）/ 新建 |
| PATCH | `/api/accounts/:id` | 修改名称/类型/备注 |
| POST | `/api/accounts/:id/archive` | 归档（余额须为 0） |
| GET/POST/PATCH/DELETE | `/api/categories` | 分类（PATCH 重命名；DELETE 为归档式删除，已使用的流水改挂兜底分类（收入=「其他收入」，支出=「其他支出」）；内置的默认分类不可编辑/删除：收入「项目收入/其他收入」，支出「工资薪酬/社保/差旅费/房租水电/经营费/员工报销/企信支付下家分包费/企信支付陈沛/车辆/人情往来/家庭支出/其他支出」，内置分类按此顺序展示，兜底的「其他」类固定在内置分类最后） |
| GET/POST/PATCH/DELETE | `/api/counterparties` | 往来单位（流水通过 `counterpartyId` 关联；PATCH 重命名并同步流水名称；DELETE 为归档式删除，流水解除关联但保留名称快照） |
| GET/POST | `/api/transactions` | 流水查询（账户/类型/日期/关键字）/ 记账 |
| PATCH | `/api/transactions/:id` | 编辑流水（全部字段整体提交，校验同新增；分录重写，审计记录修改前后内容）。由项目入账生成的流水（`linkedToProject`）不能编辑，409 `TX_LINKED_TO_PROJECT` |
| DELETE | `/api/transactions/:id` | 删除流水（物理删除，分录与附件一并删除，写审计）。由项目入账生成的流水不能单独删除（409 `TX_LINKED_TO_PROJECT`），需在项目里把对应字段切回「否」 |
| GET/POST | `/api/transactions/:id/attachments` | 流水相关文件：列表 / 上传（multipart，字段 `file`，单个 ≤20MB，每笔 ≤20 个；文件写入 BlobStore：OSS 或本机目录） |
| POST | `/api/attachments/:id/remove` | 「删除」流水文件：软删除（保留记录与存储里的文件，列表/下载不再返回，释放名额，写审计 `detach`）；整笔流水被删除时才连文件一并清理 |
| GET | `/api/attachments/:id/file` | 取文件内容（图片/PDF 内联预览，其余强制下载） |
| GET | `/api/overview` | 总览：现有金额、各账户、本月收支、趋势、分类、借款/贷款（分开统计） |
| GET | `/api/overview/integrity` | 数据完整性校验 |
| GET | `/api/imports/template` | 下载导入模板 |
| POST | `/api/imports/preview` / `commit` | 预览 / 确认导入（multipart `file`） |
| POST | `/api/imports/:id/revert` | 撤销整批导入 |
| GET | `/api/projects` / `/api/projects/:id` | 项目列表（`?contractId=` 只取某合同下的项目，合同不存在 404）/ 详情（项目只能通过 Excel 导入维护，无手工新增接口）。项目的 `batchNo` 是**只读派生值**：随所属合同的批次走，未归入合同或合同在「未分批」批次下为 null，不能通过项目接口修改 |
| PATCH | `/api/projects/:id` | 修改项目（详情页整体保存；名称不能与其他项目重名，重名返回 409）。同一事务内处理入账：「企信收到钱」`shPaid`（可省略，省略 = 保持原值、不入账不回退）否→是记**收入**（金额取企信实收），「支付下家」「支付陈沛」否→是记**支出**（金额取分包费/陈沛），入账流水的备注自动写为「批次合同动作」（批次甘肃电信为「第 N 批」/「未分批」、安徽铁通为「2025 年」；动作为「企信收到钱」/「支付+所选往来单位」/「支付陈沛」，如 `第1批HT-1支付下家甲`），需传 `postingAccountId` 和 `postingDate`（入账日期 YYYY-MM-DD，省略为服务器当天，非法日期 400）；是→否则删除对应流水（物理删除，写审计）。**已入账字段的金额可以直接改**：同一事务内调整对应流水的金额（方向、账户、日期不变，余额随之变化），并在该流水备注末尾追加一行修改记录（旧金额 → 新金额），同时写 `tx` 审计（`adjust_amount`）；已入账字段的金额必须大于 0（400），要清零须先回退入账。**只有已归入合同（已结算）的项目才能把「企信收到钱」设为是**（否则 409 `PROJECT_NOT_IN_CONTRACT`）。新建项目（`POST /api/projects`）时「企信收到钱」固定为否 |
| POST | `/api/projects/batch-recalc` | 批量重算金额（项目进度页勾选项目 →「批量计算」）：`{items:[{id, version, qxReceived, qxSubcontractFee, chenPei, qxProfit}]}`（每项带自己的 `version`，任一过期则整批 409 回滚）（整数分，前端按合同价与公式算好；合同价与是/否标记不变，单次最多 500 个）。未入账字段只改项目金额；**已入账字段同步调整对应流水的金额**，并在流水备注追加「批量计算」修改记录、写 `tx` 与项目（`batch_recalc`）审计。整批同一事务：任一项目不存在（404）、所在批次已存档（409 `BATCH_SEALED`）、已入账字段算出 0（400）则全部回滚。返回 `{projects, adjustedTransactions}` |
| POST | `/api/projects/:id/archive` | 「删除」项目：不物理删除，仅归档；已入账的项目不能删除（409），需先回退 |
| GET | `/api/projects/import/template` | 下载项目导入模板 |
| POST | `/api/projects/import/preview` / `commit` | 项目导入预览 / 确认（multipart `file`）；第 1 行表头，项目名称为「合计」的行与重复表头的说明行忽略，其余为数据；以项目名称为唯一键：已存在则更新，否则新增（合同编号可重复）；**只有「项目名称」「合同价」两列必填**，其余列均可缺失：新增时取默认值（文字空、金额 0、是否类为否），更新已有项目时缺的列保持库里原值；「备注」列写入项目备注；缺必填表头返回 422（IMPORT_HEADER_MISSING）。**批次随合同走**：「批次」列（「第15批」或 15；0 与非法写法按行报错）只用于**新建合同**时决定归属批次——合同编号在系统中不存在时自动新建合同，批次不存在也自动新建，批次留空归入「未分批」；合同编号已存在的沿用原批次，不被 Excel 改动；没有合同编号的项目不属于任何批次。**是否结算由合同编号决定**（有合同编号 = 已结算项目，留空 = 未结算项目）；「企信收到钱」列只打标记、不入账，没有合同编号却填「是」的行按行报错（422） |
| GET | `/api/contracts` / `/api/contracts/:id` | 合同列表（`?batchId=` 只取某批次下的合同，批次不存在 404；含 `batchId`/`batchNo`、合同总价=其下项目合同价之和、项目数）/ 详情（含其下全部项目） |
| POST | `/api/contracts` | 新增合同：`{batchId, contractNo, note?, projects:[{projectId, contractPrice}]}`（`note` 备注最长 200 字，省略 = 空），**必须指定存在的批次**（缺失 400、不存在 404）；只能挑未归入任何合同（= 未结算）的项目（否则 409）；**归入合同不入账**（入账在项目里把「企信收到钱」切换为是时发生）；合同总价由项目合同价求和得到；合同编号未归档内唯一（409）；单项合同价为 0 ~ 100 亿元的整数分，小数/负数/字符串/超大值一律 400 |
| PATCH | `/api/contracts/:id` | 修改合同编号、备注（`note` 最长 200 字；**省略 = 保持原值**，传空字符串 = 清空）、所属批次（`batchId` 可省略 = 不变；指定其他批次 = 合同连同其下项目一起移过去）及项目合同价；也可加入未归入任何合同的已有项目（否则 409，整体不落库；加入不入账）；请求里没出现的已有项目保持不变，这里不能移除项目 |
| POST | `/api/contracts/:id/archive` | 「删除」合同：不物理删除，仅归档；**合同内部还有项目时拒绝**（409 CONTRACT_HAS_PROJECTS），需先删除其下项目（已入账的项目要先回退入账才能删） |
| GET/POST | `/api/batches` | 批次列表（按批次号 / 年份倒序，含合同数、项目数、合同总价、企信实收、企信利润，均为整数分之和；`?area=` 只返回该区域）/ 新增 `{area?, batchNo, note?}`：`area` 省略 = 甘肃电信；甘肃电信批次号为 1 ~ 100000 的整数，安徽铁通 `batchNo` 是年份 1990 ~ 2100；同一区域内未归档唯一（409 DUPLICATE_BATCH_NO），非法值 400 |
| GET/PATCH | `/api/batches/:id` | 批次详情 / 修改批次号（安徽铁通为年份）与备注（变化同步到其下项目；区域不能改；甘肃电信 0 号「未分批」不能改号，可改备注） |
| POST | `/api/batches/:id/archive` | 「删除」批次：不物理删除，仅归档；批次下还有合同时拒绝（409 BATCH_HAS_CONTRACTS），「未分批」不可删除（403） |
| POST | `/api/batches/seal` | **存档**：`{batches:[{id, version}, …]}` 手动挑选若干批次（任一批次 `version` 过期则整体 409 `VERSION_CONFLICT`，都不存档）。存档时后端再校验一次：批次下每个项目的「企信收到钱 / 支付下家 / 支付陈沛」都必须为是（安徽铁通批次只要求「企信收到钱」为是），任一批次不满足则 409 `BATCH_NOT_FINISHED`（message 指出是哪个项目缺哪一步），**整体拒绝、都不存档**（事务）；已是存档状态 409；批次不存在 404；空批次（没有项目）可以存档。存档只是给批次打 `sealedAt` 时间戳，与「删除」（`archived`）无关 |
| POST | `/api/batches/:id/unseal` | **取消存档**：批次放回正在结算中；不是存档状态 409 `BATCH_NOT_SEALED` |

**存档批次整批只读**：批次的 `sealedAt` 有值时，其批次本身（改号/备注/删除）、其下合同（编辑/删除/加项目/移入移出）、其下项目（编辑含切换三项流程/删除/换合同）、批次相关文件（上传/删除）一律 409 `BATCH_SEALED`；Excel 导入命中存档批次（更新其下项目、引用其合同编号、在其中新建合同）按行报错、整批不入库；要改先取消存档。存档批次仍可读取。未归入合同的项目不属于任何批次，不受影响。`GET /api/batches?sealed=false` 只返回正在结算中的批次（界面「正在结算中」页），`?sealed=true` 只返回存档的批次（界面「存档」页），省略 = 全部。

**区域（甘肃电信 / 安徽铁通）**：项目管理侧边栏是三级菜单「区域 → 正在结算中 / 未结算项目 / 存档」，路由为 `/projects/:areaKey/...`（`gansu` / `anhui`，见 shared 的 `PROJECT_AREA_KEYS`；旧的无区域前缀路径重定向到甘肃电信）。两个区域的页面结构一致，数据各自独立：
- **批次归属单一区域**（`batch.area`，默认甘肃电信）。甘肃电信的批次用**批次号**（第 N 批，1 ~ 100000，0 = 未分批）；安徽铁通的批次用**年份**（如 2009 年，只存一个整数，范围 1990 ~ 2100），年份存在同一个 `batchNo` 字段里。批次号 / 年份**在同一区域内唯一**，两个区域互不冲突（甘肃第 2009 批与安徽 2009 年可以并存）。`POST /api/batches` 的 `area` 省略 = 甘肃电信；`PATCH` 不能改区域（传了不同值 400）。安徽铁通没有「未分批」批次。标题统一用 shared 的 `batchTitleOf(area, batchNo)`：「第 15 批」/「2009 年」。
- **严格一致**：合同所属批次的区域必须等于其下每个项目的区域，否则 409 `AREA_MISMATCH`——新增 / 修改合同（加入项目、把合同移到另一区域的批次）、项目换合同、已归入合同的项目改区域、Excel 导入（已有合同、同一新合同下区域不一致、安徽铁通新合同未写年份）都会校验。
- `GET /api/batches`、`GET /api/contracts`（合同按其批次的区域）、`GET /api/projects` 支持 `?area=甘肃电信|安徽铁通`（非法值 400）；前端各页面按菜单所在区域传入。
- **Excel 导入**的「批次」列按该行区域解释：甘肃电信写「第15批」/ 15，安徽铁通写「2009年」/ 2009；写法与区域不符、年份越界按行报错；新合同建在该行区域下的批次里。
- 存档 / 取消存档目前仍是整批动作，与区域无关（安徽铁通的存档逻辑待定）。

## 路线图

- [x] 单机版骨架：账户、记账（收入/支出/借款/贷款）、总览、Excel 导入、删除/撤销、审计日志
- [x] **多用户改造·第一期：数据层迁移到 PostgreSQL**（异步数据层、事务内行锁 / 咨询锁 / 唯一索引防并发、并发测试，见 `src/concurrency.test.ts`）
- [x] **多用户改造·第二期：用户 / 角色（管理员、用户）/ 登录（JWT access + refresh 轮换）、审计记录操作人、乐观锁**（`version` 列，请求体带 version，冲突 409 `VERSION_CONFLICT`），前端有登录页、用户管理、操作日志
- [x] **多用户改造·第三期：附件改对象存储（阿里云 OSS，私有桶，后端中转上传 / 代理下载）、后端容器化（Dockerfile + 示例 compose）**；真实上云（建桶、RAM 账号、RDS、容器运行环境）由运维按「部署」一节操作
- [x] **多用户改造·第四期：Web 与 Tauri 远程模式**——前端是纯客户端（服务器地址可配置，桌面端可在登录页切换）；桌面壳移除随包后端；Web 静态站 + Nginx 与 API 同域部署（`Dockerfile.web`）；refresh token 二选一交付；`FM_TRUST_PROXY`；修复模板下载 / 附件预览不带 token 的 401
- [x] **多用户改造·第五期：上线加固**——CORS 来源白名单（内置 Tauri 来源 + `FM_CORS_ORIGINS`）；登录 / 刷新按 IP 限流、锁定防枚举、管理员手动解锁；请求层加固（超时、请求体 / multipart 限制、请求 ID、日志脱敏、统一安全响应头）；就绪探针；优雅关闭；过期会话清理；Nginx 适配云负载均衡终止 HTTPS（真实 IP / 协议、HSTS、CSP、限流）；备份恢复脚本、自动化演练与手册。**云上配置与手工演练见「上线检查清单」，完成后方可正式上线**
- [ ] 对账（银行流水核对）、报表导出（Excel/PDF）
- [ ] 手机端（uni-app / Flutter）调用同一套 API

## 已知待办 / 注意

- 应用图标为占位图（`src-tauri/icons/`），发布前请替换（`npx tauri icon <png>` 可生成全套）。
- 导入模板仅支持收入/支出；借款/贷款请手工录入。
