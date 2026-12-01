# AGENTS.md

公司财务桌面软件。npm workspaces monorepo：`packages/shared`、`apps/server`、`apps/desktop`。详见 README.md。

## 必须遵守的规则

- 金额一律「整数分」，只用 `@fm/shared` 的 `toCents/fromCents/formatMoney` 转换；不要在任何地方用浮点做金额运算。
- 余额由流水推导，不要新增存储余额的列。`account.opening_balance`（期初余额）是建账时输入的数字，**不可修改、不随流水变化**（更新接口不接收它）。账户有新建日期 `account.opened_on`（不展示、不可改）：**早于新建日期（不含当天）的流水不计入当前余额，改为调整「未入账金额」`Account.unpostedAmount` = 期初余额 − 早于新建日期的流水净额（过去的收入已入账所以减少它，过去的支出增加它；只读，允许为负，不拒绝）**；当天及之后的流水才计入当前余额（= 期初余额 + 这部分流水）。两个值都由 `AccountService` 的查询实时推导，流水写路径无需额外处理。
- 删除规则：交易「删除」是物理删除（用 `TransactionService.remove/removeWithinTx`，分录/附件/项目入账关联一并删除，删除前内容写入审计）；账户、合同、批次、项目只「归档」；附件「删除」是软删除（`deleted_at`）。由项目入账生成的流水不能单独编辑/删除（只能在项目里切回「否」回退）；但项目里已入账字段的**金额可以修改**（编辑项目、批量计算），只能通过 `TransactionService.adjustAmountWithinTx` 调整该流水的金额——它会在流水备注追加修改记录并写 `adjust_amount` 审计，不要绕过它直接改 `tx_line`。写操作需同时 `writeAudit`。`tx.status` 列已不再使用（恒为 `normal`），不要再引入「作废」概念。
- 批次「存档」（`batch.sealed_at` 有值）与「归档/删除」（`archived`）是两回事：存档批次整批只读。任何会修改批次、合同、项目、批次附件的写接口，都必须先调用 `services/sealGuard.ts` 的 `assertBatchWritable / assertContractWritable / assertProjectWritable`（返回 409 `BATCH_SEALED`），新增接口时不要漏掉；Excel 导入命中存档批次整批拒绝。存档要求批次下所有项目「企信收到钱 / 支付下家 / 支付陈沛」全为是（**安徽铁通不使用支付下家 / 支付陈沛，只要求「企信收到钱」为是**），由 `BatchService.seal` 在事务内按批次区域校验。
- 区域（甘肃电信 / 安徽铁通）：**批次归属单一区域**（`batch.area`），批次号 / 年份在同一区域内唯一。甘肃电信批次用批次号，安徽铁通批次用年份（1990 ~ 2100，存在 `batch_no` 里，没有「未分批」）；标题一律用 `@fm/shared` 的 `batchTitleOf(area, batchNo)`，不要手写「第 N 批」。**严格一致**：合同所属批次的区域必须等于其下项目的区域（409 `AREA_MISMATCH`），任何会让项目进入合同 / 移动合同 / 改项目区域的写路径（合同新增修改、项目换合同、Excel 导入）都要校验。前端项目页路由带 `:areaKey`（`gansu` / `anhui`），层级跳转用 `useProjectRoutes().withArea()`，不要手写 `/projects/...` 路径。
- 地市字典（侧边栏「设置 → 区域管理」，`region` 表 / `RegionService` / `/api/regions`）：区域本身固定不可维护，只按区域维护地市名称；`project.region` 仍存名称文本（无外键）。重命名同步更新同区域下项目的地市文本，删除是归档式（项目上的文本不变）。项目表单的地市下拉只读字典，不要再用 `/api/projects/regions`（仅保留作兼容）。「设置」菜单下还有「账户管理」（路由 `/settings/accounts`）。
- **数据库是 PostgreSQL**（`pg` 连接池，连接串来自环境变量 `DATABASE_URL`，缺失或格式错误后端拒绝启动）。数据层统一走 `db/database.ts` 的 `Db / Tx / Queryable`：SQL 仍用 `?` 占位符书写（由 `toPgSql` 转成 `$n`），`get / all / run / exec / transaction` 全部**异步**，务必 `await`。**不要**直接用 `pg` 的 `pool.query`，也不要再引入同步数据库。
- **事务约定**：`db.transaction(async (tx) => ...)` 里**所有** SQL 必须通过这个 `tx` 执行，绝不能在事务回调里再用 `this.db`（那是另一条连接，看不到未提交的数据，还可能死锁）。名字以 `WithinTx` 结尾的方法第一个参数就是调用方的 `tx`；需要被事务内外复用的读方法接受 `db: Queryable = this.db`。嵌套事务（`tx.transaction`）用保存点实现，内层失败只回滚内层——要捕获「唯一约束冲突后转成 409」时，把那条 INSERT / UPDATE 包在 `tx.transaction(...)` 里再 `isUniqueViolation(e)`，否则外层事务会被 PG 标记为已中止。
- **并发正确性（多用户同时操作）**：PG 默认 `READ COMMITTED`，「先查再写」会被并发插队。凡是「检查 → 写入」的路径必须在事务内加锁后再检查：`SELECT ... FOR UPDATE`（锁行：批次、项目、流水、账户、导入批次）、`FOR SHARE`（记账时读账户 / 往来单位，与归档互斥）、`pg_advisory_xact_lock`（按文件哈希 / 固定 key 串行化导入）。多行加锁**按 id 排序**避免死锁。唯一性必须有数据库的**唯一索引**兜底（部分唯一索引 `WHERE archived = 0`），冲突转 409，不能只靠应用层先查。写入语句本身带守卫条件作为纵深防御（如归入合同 `WHERE contract_id IS NULL AND archived = 0`，影响 0 行则 409）。新增这类路径要在 `src/concurrency.test.ts` 补并发用例；那里用 `testing/hooks.ts` 的 `raceWindow()` 在「检查之后、写入之前」放大竞态窗口（生产环境是空操作），改动锁语义后请自己「去掉锁看测试是否变红」验证。
- **连接池超时**：`db/database.ts` 的 `poolTimeouts()` 给每条连接设了 `statement_timeout / lock_timeout / idle_in_transaction_session_timeout`，池本身有 `connectionTimeoutMillis / idleTimeoutMillis`（环境变量 `FM_DB_*_MS` 可覆盖，见该函数）。数据库故障或锁等待时请求会快速失败，不会无限挂起；**不要在业务代码里关掉它们**。迁移是例外（`runMigrations` 在专用连接上放宽并用完即销毁）。**持有行锁 / 咨询锁期间不要做大量逐条查询**：需要校验很多行时先用固定条数的批量查询（`= ANY(?)`、`unnest`）取回内存再判断（参考 `ProjectService.validateAgainstDb`；`importScale.test.ts` 守着这一点）。Excel 读取等纯 CPU 工作放在事务和锁之外。
- **文本搜索**：PG 的 `LIKE` 区分大小写，用户可见的关键字搜索一律用 `ILIKE ... ESCAPE '\\'`（与迁移前 SQLite 行为一致，`search.test.ts` 覆盖）。
- **seed 脚本安全守卫**（`apps/server/scripts/seedGuard.ts`）：`pg` 会让连接串的查询参数（`?host=`）覆盖 URL 里的主机，所以守卫拒绝任何带查询串的 `--db`，并只用守卫返回的「干净连接串」连库。不要绕开它，也不要在 seed 里直接用原始 `opt.db`。
- 金额列是 `BIGINT`，`db/database.ts` 已注册类型解析器把 int8 / numeric 转成 JS number（整数分远小于 2^53）。不要删这两行，也不要绕开它，否则 `SUM / COUNT` 会返回字符串。
- 排序：PG 默认按数据库 collation 排序，中文顺序与 SQLite 的字节序不同。**需要稳定顺序的文本排序用 `COLLATE "C"`**（`SELECT DISTINCT` 的 `ORDER BY` 表达式必须出现在选择列表里，需要时包一层子查询）。同一 `created_at` 下的稳定先后用各表的自增列 `seq`（替代 SQLite 的 `rowid`），如 `ORDER BY created_at DESC, seq DESC`。布尔标志列沿用 `SMALLINT 0/1`，不要改成 boolean。
- `apps/server/src/db/migrations.ts`：**只追加新 version，不修改已有迁移**（v1 是迁移到 PostgreSQL 时一次性写成的初始 schema，等价于此前 SQLite 版的最终结构）。加字段 / 建表 / 改索引都新增 `version: N+1`（如 `ALTER TABLE x ADD COLUMN ...`），已有的库启动时自动升级，不需要删库重建，也不要再去改 v1。迁移与版本记录在同一个事务里执行（PG 的 DDL 是事务性的，失败整体回滚），并持有咨询锁，多个后端实例同时启动不会并发迁移。新增迁移要在 `db/migrations.test.ts` 补「从旧版本升级、数据不丢」的测试。库里记录了当前程序不认识的迁移版本（库已被更新版本的程序升级过）时，后端启动会拒绝并提示（`db/database.ts` 的 `assertCompatible`，退出码 78，不修改库里的数据）。
- 新增/修改接口需在 `apps/server/src/app.test.ts`（或同目录新测试）补测试。测试用 `testing/app.ts` 的 `buildTestApp()`（每个用例独立 schema，用完 `dispose()`）；测试里直接查库用 `testing/sql.ts` 的 `sql(db, text).get/all/run`（异步），注意 PG 的布尔表达式返回 `true/false` 而不是 `1/0`。
- 前端不直接写 fetch，统一走 `apps/desktop/src/api/`。
- 后端默认只监听 127.0.0.1（`FM_HOST` 可改为 `0.0.0.0` 用于上线部署，但**当前没有登录认证，上线前必须先完成第二期的认证与 CORS 收紧，不要直接暴露到公网**）。

## 命令

- 测试：`npm test`；类型检查：`npm run typecheck`
- 开发统一入口：`npm run dev`（本地 PG + 后端 + 前端 + Tauri 桌面窗口一起启动，关窗口即全部退出）。本机不需要装 PostgreSQL：开发用 `embedded-postgres`（devDependency）自动拉起，监听 `127.0.0.1:54329`，数据目录 `%APPDATA%\financial-management\pgdata`；设置了 `DATABASE_URL` 则改连它。
- 单独启动：`npm run dev:server`（PG + 后端）/ `npm run dev:pg -w @fm/server`（仅本地 PG）/ `npm run dev:web` / `npm run tauri:dev`（需后端已运行）
- 前端构建验证：`npm run build:web`
- 一键打包安装包：`npm run package`（= 打包后端 + `tauri build`，产物在 `apps/desktop/src-tauri/target/release/bundle/nsis/`）。后端打包产物 `server.cjs` 是纯 JS（已无原生模块），运行时必须有 `DATABASE_URL`；发布版 Tauri sidecar 读取环境变量 `FM_DATABASE_URL` 传给它（过渡做法，多用户上线后桌面端改连远程服务器）。
- 单独打包后端：`npm run bundle -w @fm/server`
- 测试用的 PG：`npm test` 经 vitest `globalSetup`（`src/testing/globalSetup.ts`）自动启一个临时嵌入式 PG（随机端口，跑完删除）；也可设 `TEST_DATABASE_URL` 指向自备 PG。每个用例一个独立 schema，不碰开发库。
- 演示假数据：`npm run dev:demo`（演示库为空时自动生成并用它启动，开发库 `financial_management` 不受影响；已有数据直接使用，`-- --reset` 清空重建）；只生成用 `npm run seed -w @fm/server`（脚本只允许写**本机、库名含 demo / test** 的库，拒绝开发库与任何远程库；必须走服务层造数据，不要直接写 SQL）。
- 开发 / 演示库的端口、库名、账号规则同时存在于 `apps/server/src/config.ts`（`DEV_PG_PORT / DEV_DB_NAME / DEMO_DB_NAME / DEV_PG_USER / DEV_PG_PASSWORD`）和根 `scripts/dev-demo.mjs`（`PG_PORT / DEMO_DB`），修改时两处同步。`dev:demo` 只通过子进程环境变量 `FM_USE_DEMO=1` 让后端选演示库，不修改任何文件。

## 注意

- Node 24 + npm 11：安装脚本需显式批准（`npm approve-scripts`），esbuild 已批准。`@embedded-postgres/*` 的 postinstall 只是在 Linux / macOS 重建符号链接，Windows 上无需批准。
- 命令行用 PowerShell 5.1 调接口传中文需显式 UTF-8 字节，否则会出现 `????`（客户端编码问题，非服务端问题）。
- `src-tauri/src/lib.rs` 的 Job Object 必须在派生任何子进程之前调用（`run()` 第一行），否则 sidecar 不会被系统带走。
- 传给 Node sidecar 的路径必须经 `to_plain_path()` 去掉 Windows 的 `\\?\` 前缀，否则后端启动失败。
- 后端端口：**发布版是随机端口**（Rust 选好后经 `FM_PORT` 传给后端，前端经 `get_backend_url` 取得），不要在前端写死端口。只有**开发版固定端口 `17890`**，它出现在三处需同步：`apps/server/src/config.ts`(`DEFAULT_PORT`)、`src-tauri/src/lib.rs`(`DEV_BACKEND_PORT`)、`apps/desktop/src/api/backend.ts`(`DEV_BASE`)，另外根 `package.json` 的 `dev` 脚本里 wait-on 地址也要一致（首次要初始化本地 PG，wait-on 超时放宽为 120 秒）。CSP 已放宽为 `http://127.0.0.1:*`，无需随端口修改。
- 附件文件目前仍写在本机目录（`FM_ATTACHMENTS_DIR` 或 `<数据目录>/attachments`）：这是单机时代的做法，**多实例 / 多机部署前必须换成对象存储**（改造计划第三期），否则不同实例看不到彼此的文件。
- `src-tauri/Cargo.toml` 里 `tauri` 依赖的 `devtools` feature 必须保留：发布版靠它支持 F12 / 右键「检查」/ Ctrl+Shift+I 打开前端开发者工具（debug 版本来就可用）。
- `src-tauri/Cargo.toml` 的 `custom-protocol` feature 必须保持为 default：直接 `cargo build --release` 时靠它内嵌前端资源，缺了它 release 版会去连 devUrl（ERR_CONNECTION_REFUSED）。`tauri dev` 用 `--no-default-features` 关闭它，`tauri build` 自动开启。
