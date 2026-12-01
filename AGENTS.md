# AGENTS.md

公司财务桌面软件。npm workspaces monorepo：`packages/shared`、`apps/server`、`apps/desktop`。详见 README.md。

## 必须遵守的规则

- 金额一律「整数分」，只用 `@fm/shared` 的 `toCents/fromCents/formatMoney` 转换；不要在任何地方用浮点做金额运算。
- 余额由流水推导，不要新增存储余额的列。`account.opening_balance`（期初余额）是建账时输入的数字，**不可修改、不随流水变化**（更新接口不接收它）。账户有新建日期 `account.opened_on`（不展示、不可改）：**早于新建日期（不含当天）的流水不计入当前余额，改为调整「未入账金额」`Account.unpostedAmount` = 期初余额 − 早于新建日期的流水净额（过去的收入已入账所以减少它，过去的支出增加它；只读，允许为负，不拒绝）**；当天及之后的流水才计入当前余额（= 期初余额 + 这部分流水）。两个值都由 `AccountService` 的查询实时推导，流水写路径无需额外处理。
- 删除规则：交易「删除」是物理删除（用 `TransactionService.remove/removeWithinTx`，分录/附件/项目入账关联一并删除，删除前内容写入审计）；账户、合同、批次、项目只「归档」；附件「删除」是软删除（`deleted_at`）。由项目入账生成的流水不能单独编辑/删除（只能在项目里切回「否」回退）；但项目里已入账字段的**金额可以修改**（编辑项目、批量计算），只能通过 `TransactionService.adjustAmountWithinTx` 调整该流水的金额——它会在流水备注追加修改记录并写 `adjust_amount` 审计，不要绕过它直接改 `tx_line`。写操作需同时 `writeAudit`。`tx.status` 列已不再使用（恒为 `normal`），不要再引入「作废」概念。
- 批次「存档」（`batch.sealed_at` 有值）与「归档/删除」（`archived`）是两回事：存档批次整批只读。任何会修改批次、合同、项目、批次附件的写接口，都必须先调用 `services/sealGuard.ts` 的 `assertBatchWritable / assertContractWritable / assertProjectWritable`（返回 409 `BATCH_SEALED`），新增接口时不要漏掉；Excel 导入命中存档批次整批拒绝。存档要求批次下所有项目「企信收到钱 / 支付下家 / 支付陈沛」全为是（**安徽铁通不使用支付下家 / 支付陈沛，只要求「企信收到钱」为是**），由 `BatchService.seal` 在事务内按批次区域校验。
- 区域（甘肃电信 / 安徽铁通）：**批次归属单一区域**（`batch.area`），批次号 / 年份在同一区域内唯一。甘肃电信批次用批次号，安徽铁通批次用年份（1990 ~ 2100，存在 `batch_no` 里，没有「未分批」）；标题一律用 `@fm/shared` 的 `batchTitleOf(area, batchNo)`，不要手写「第 N 批」。**严格一致**：合同所属批次的区域必须等于其下项目的区域（409 `AREA_MISMATCH`），任何会让项目进入合同 / 移动合同 / 改项目区域的写路径（合同新增修改、项目换合同、Excel 导入）都要校验。前端项目页路由带 `:areaKey`（`gansu` / `anhui`），层级跳转用 `useProjectRoutes().withArea()`，不要手写 `/projects/...` 路径。
- 地市字典（侧边栏「设置 → 区域管理」，`region` 表 / `RegionService` / `/api/regions`）：区域本身固定不可维护，只按区域维护地市名称；`project.region` 仍存名称文本（无外键）。重命名同步更新同区域下项目的地市文本，删除是归档式（项目上的文本不变）。项目表单的地市下拉只读字典，不要再用 `/api/projects/regions`（仅保留作兼容）。「设置」菜单下还有「账户管理」（路由 `/settings/accounts`）。
- `apps/server/src/db/migrations.ts`：**只追加新 version，不修改已有迁移**（v1 是早期压平后的初始 schema）。加字段 / 建表 / 改索引都新增 `version: N+1`（如 `ALTER TABLE x ADD COLUMN ...`），本地已有的库（含演示库）启动时自动升级，**不需要删库重建**，也不要再去改 v1。新增迁移要在 `db/migrations.test.ts` 补「从旧版本升级、数据不丢」的测试。库里记录了当前程序不认识的迁移版本（历史遗留的旧结构库）时，后端启动会拒绝并提示（`db/database.ts` 的 `assertCompatible`，退出码 78，不修改库里的数据）。
- 新增/修改接口需在 `apps/server/src/app.test.ts`（或同目录新测试）补测试。
- 前端不直接写 fetch，统一走 `apps/desktop/src/api/`。
- 后端只监听 127.0.0.1。

## 命令

- 测试：`npm test`；类型检查：`npm run typecheck`
- 开发统一入口：`npm run dev`（后端 + 前端 + Tauri 桌面窗口一起启动，关窗口即全部退出）
- 单独启动：`npm run dev:server` / `npm run dev:web` / `npm run tauri:dev`（需后端已运行）
- 前端构建验证：`npm run build:web`
- 一键打包安装包：`npm run package`（= 打包后端 sidecar + `tauri build`，产物在 `apps/desktop/src-tauri/target/release/bundle/nsis/`）
- 单独打包后端 sidecar：`npm run bundle -w @fm/server`
- 演示假数据：`npm run dev:demo`（demo.db 不存在时自动生成并用它启动，真实库 `finance.db` 不受影响）；只生成用 `npm run seed -w @fm/server`（脚本拒绝写 `finance.db`；必须走服务层造数据，不要直接写 SQL）
- 演示库路径规则同时存在于 `apps/server/src/config.ts`(`getDemoDbPath`) 和根 `scripts/dev-demo.mjs`，修改时两处同步。`dev:demo` 只通过子进程环境变量设置 `FM_DB_PATH`，不修改任何文件。

## 注意

- Node 24 + npm 11：安装脚本需显式批准（`npm approve-scripts`），better-sqlite3 / esbuild 已批准。
- 命令行用 PowerShell 5.1 调接口传中文需显式 UTF-8 字节，否则会出现 `????`（客户端编码问题，非服务端问题）。
- `src-tauri/src/lib.rs` 的 Job Object 必须在派生任何子进程之前调用（`run()` 第一行），否则 sidecar 不会被系统带走。
- 传给 Node sidecar 的路径必须经 `to_plain_path()` 去掉 Windows 的 `\\?\` 前缀，否则后端启动失败。
- 后端端口：**发布版是随机端口**（Rust 选好后经 `FM_PORT` 传给后端，前端经 `get_backend_url` 取得），不要在前端写死端口。只有**开发版固定端口 `17890`**，它出现在三处需同步：`apps/server/src/config.ts`(`DEFAULT_PORT`)、`src-tauri/src/lib.rs`(`DEV_BACKEND_PORT`)、`apps/desktop/src/api/backend.ts`(`DEV_BASE`)，另外根 `package.json` 的 `dev` 脚本里 wait-on 地址也要一致。CSP 已放宽为 `http://127.0.0.1:*`，无需随端口修改。
- `src-tauri/Cargo.toml` 里 `tauri` 依赖的 `devtools` feature 必须保留：发布版靠它支持 F12 / 右键「检查」/ Ctrl+Shift+I 打开前端开发者工具（debug 版本来就可用）。
- `src-tauri/Cargo.toml` 的 `custom-protocol` feature 必须保持为 default：直接 `cargo build --release` 时靠它内嵌前端资源，缺了它 release 版会去连 devUrl（ERR_CONNECTION_REFUSED）。`tauri dev` 用 `--no-default-features` 关闭它，`tauri build` 自动开启。
