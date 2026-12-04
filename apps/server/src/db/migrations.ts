/**
 * 数据库迁移（PostgreSQL）：按 version 递增顺序执行，已执行的版本记录在 schema_migrations。
 *
 * 规则：只追加新 version，不修改已有迁移。加字段 / 建表 / 改索引都新增一个 version（如 `ALTER TABLE x ADD COLUMN ...`），
 * 已有的库启动时自动升级。迁移 SQL 与版本记录在同一个事务里执行（PostgreSQL 的 DDL 支持事务），失败整体回滚。
 *
 * v1 是迁移到 PostgreSQL 时一次性写成的初始 schema（等价于此前 SQLite 版 v1~v10 合并后的最终结构，
 * 内置分类 / 内置往来单位也在这里写入）；之后的改动都以 v2、v3… 追加。
 *
 * 约定：
 * - 主键一律是应用生成的 UUID 文本（TEXT）；时间戳是 ISO-8601 文本（与原有接口格式一致）；
 * - 金额一律 BIGINT 整数分（由 pg 类型解析器转成 JS number）；
 * - 布尔标志沿用 SMALLINT 0/1，避免改动全部业务代码；
 * - `seq` 列（自增）用来在 created_at 相同时按插入顺序稳定排序，替代 SQLite 的 rowid。
 */
export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const migrations: Migration[] = [
  {
    version: 1,
    name: 'init',
    sql: `
      -- 账户：银行 / 支付宝 / 微信等
      CREATE TABLE account (
        id              TEXT PRIMARY KEY,
        name            TEXT NOT NULL,
        type            TEXT NOT NULL,
        currency        TEXT NOT NULL DEFAULT 'CNY',
        opening_balance BIGINT NOT NULL DEFAULT 0,   -- 整数分；建账后不可修改
        note            TEXT NOT NULL DEFAULT '',
        archived        SMALLINT NOT NULL DEFAULT 0,
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        device_id       TEXT NOT NULL,
        bank_name       TEXT NOT NULL DEFAULT '',
        account_no      TEXT NOT NULL DEFAULT '',
        -- 新建日期（YYYY-MM-DD）：早于该日期的流水不计入当前余额，只调整「未入账金额」
        opened_on       TEXT NOT NULL DEFAULT '',
        version         INTEGER NOT NULL DEFAULT 1,
        seq             BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE UNIQUE INDEX uq_account_name ON account(name) WHERE archived = 0;

      -- 分类（收入/支出，支持一级父子）；内置分类由 CategoryService.seedDefaults 首次启动时写入
      CREATE TABLE category (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        kind       TEXT NOT NULL CHECK (kind IN ('income','expense')),
        parent_id  TEXT REFERENCES category(id),
        created_at TEXT NOT NULL,
        builtin    SMALLINT NOT NULL DEFAULT 0,
        archived   SMALLINT NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        version    INTEGER NOT NULL DEFAULT 1,
        seq        BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE UNIQUE INDEX uq_category_kind_name ON category(kind, name);

      -- 往来单位主数据（tx.counterparty 保留为名称快照）；内置单位不可编辑/删除，列表中排在最前
      CREATE TABLE counterparty (
        id         TEXT PRIMARY KEY,
        name       TEXT NOT NULL,
        archived   SMALLINT NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        builtin    SMALLINT NOT NULL DEFAULT 0 CHECK (builtin IN (0,1)),
        sort_order INTEGER NOT NULL DEFAULT 0,
        version    INTEGER NOT NULL DEFAULT 1,
        seq        BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE UNIQUE INDEX uq_counterparty_name ON counterparty(name);

      -- Excel 导入批次，支持整批撤销
      CREATE TABLE import_batch (
        id             TEXT PRIMARY KEY,
        file_name      TEXT NOT NULL,
        file_hash      TEXT NOT NULL,
        row_count      INTEGER NOT NULL,
        imported_count INTEGER NOT NULL,
        status         TEXT NOT NULL DEFAULT 'committed' CHECK (status IN ('committed','reverted')),
        created_at     TEXT NOT NULL
      );
      CREATE INDEX idx_import_batch_hash ON import_batch(file_hash);

      -- 交易主表：删除为物理删除（删除前内容写入审计）；status 恒为 normal，不再使用「作废」概念
      CREATE TABLE tx (
        id              TEXT PRIMARY KEY,
        occurred_on     TEXT NOT NULL,                 -- YYYY-MM-DD
        type            TEXT NOT NULL CHECK (type IN ('income','expense','borrow','loan')),
        -- 借款/贷款的子类型：lend 企信借别人钱 / repay_in 别人还企信钱 / loan 贷款 / repay_out 还贷；收入/支出为 NULL
        sub_type        TEXT,
        summary         TEXT NOT NULL,
        category_id     TEXT REFERENCES category(id),
        counterparty    TEXT NOT NULL DEFAULT '',
        note            TEXT NOT NULL DEFAULT '',
        status          TEXT NOT NULL DEFAULT 'normal' CHECK (status IN ('normal','voided')),
        import_batch_id TEXT REFERENCES import_batch(id),
        fingerprint     TEXT,                          -- 导入去重指纹
        created_at      TEXT NOT NULL,
        updated_at      TEXT NOT NULL,
        version         INTEGER NOT NULL DEFAULT 1,    -- 乐观锁版本号：每次修改 +1
        device_id       TEXT NOT NULL,
        counterparty_id TEXT REFERENCES counterparty(id),
        seq             BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE INDEX idx_tx_occurred ON tx(occurred_on);
      CREATE INDEX idx_tx_fingerprint ON tx(fingerprint);
      CREATE INDEX idx_tx_batch ON tx(import_batch_id);
      CREATE INDEX idx_tx_counterparty ON tx(counterparty_id);
      CREATE INDEX idx_tx_category ON tx(category_id);

      -- 交易分录：同一笔交易所有分录之和必须为 0（钱不会凭空出现）
      CREATE TABLE tx_line (
        id         TEXT PRIMARY KEY,
        tx_id      TEXT NOT NULL REFERENCES tx(id),
        account_id TEXT NOT NULL REFERENCES account(id),
        amount     BIGINT NOT NULL                     -- 正=流入 负=流出（分）
      );
      CREATE INDEX idx_line_tx ON tx_line(tx_id);
      CREATE INDEX idx_line_account ON tx_line(account_id);

      -- 流水附件：文件本体在存储里，库里只存元数据；删除为软删除（deleted_at）
      CREATE TABLE tx_attachment (
        id          TEXT PRIMARY KEY,
        tx_id       TEXT NOT NULL REFERENCES tx(id),
        file_name   TEXT NOT NULL,            -- 用户上传时的原始文件名（展示/下载用）
        stored_name TEXT NOT NULL,            -- 存储里的文件名（id + 扩展名，避免重名与路径注入）
        mime_type   TEXT NOT NULL,
        size        BIGINT NOT NULL,          -- 字节数
        created_at  TEXT NOT NULL,
        device_id   TEXT NOT NULL,
        deleted_at  TEXT,
        seq         BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE INDEX idx_tx_attachment_tx ON tx_attachment(tx_id);

      -- 批次：批次归属单一区域，同一区域内批次号（安徽铁通为年份）在未归档批次中唯一
      -- sealed_at：存档时间。NULL = 正在结算中；有值 = 已存档（只读，其下合同/项目/文件都不能再改）
      CREATE TABLE batch (
        id         TEXT PRIMARY KEY,
        batch_no   INTEGER NOT NULL,
        note       TEXT NOT NULL DEFAULT '',
        archived   SMALLINT NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        device_id  TEXT NOT NULL,
        sealed_at  TEXT,
        area       TEXT NOT NULL DEFAULT '甘肃电信' CHECK (area IN ('甘肃电信','安徽铁通')),
        version    INTEGER NOT NULL DEFAULT 1,
        seq        BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE UNIQUE INDEX uq_batch_area_no ON batch(area, batch_no) WHERE archived = 0;

      -- 批次的相关文件：与流水附件共用同一个存储；删除为软删除（deleted_at）
      CREATE TABLE batch_attachment (
        id          TEXT PRIMARY KEY,
        batch_id    TEXT NOT NULL REFERENCES batch(id),
        file_name   TEXT NOT NULL,
        stored_name TEXT NOT NULL,
        mime_type   TEXT NOT NULL,
        size        BIGINT NOT NULL,
        created_at  TEXT NOT NULL,
        device_id   TEXT NOT NULL,
        deleted_at  TEXT,
        seq         BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE INDEX idx_batch_attachment_batch ON batch_attachment(batch_id);

      -- 合同：归属一个批次；合同编号在未归档合同中唯一
      CREATE TABLE contract (
        id          TEXT PRIMARY KEY,
        contract_no TEXT NOT NULL,
        archived    SMALLINT NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        device_id   TEXT NOT NULL,
        batch_id    TEXT REFERENCES batch(id),
        note        TEXT NOT NULL DEFAULT '',
        version     INTEGER NOT NULL DEFAULT 1,
        seq         BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE UNIQUE INDEX uq_contract_no ON contract(contract_no) WHERE archived = 0;
      CREATE INDEX idx_contract_batch_id ON contract(batch_id);

      -- 项目（只有一张表）：是否结算由 contract_id 是否有值区分——有合同 = 已结算，没有 = 未结算。
      -- 金额一律整数分。sh_paid（企信收到钱）否→是时按企信实收入账，由 project_posting 记录对应流水。
      CREATE TABLE project (
        id                  TEXT PRIMARY KEY,
        contract_no         TEXT NOT NULL,
        region              TEXT NOT NULL DEFAULT '',
        name                TEXT NOT NULL,
        contract_price      BIGINT NOT NULL DEFAULT 0,
        qx_received         BIGINT NOT NULL DEFAULT 0,
        qx_subcontract_fee  BIGINT NOT NULL DEFAULT 0,
        chen_pei            BIGINT NOT NULL DEFAULT 0,
        qx_profit           BIGINT NOT NULL DEFAULT 0,
        sh_paid             SMALLINT NOT NULL DEFAULT 0 CHECK (sh_paid IN (0,1)),
        paid_subcontractor  SMALLINT NOT NULL DEFAULT 0 CHECK (paid_subcontractor IN (0,1)),
        paid_chen_pei       SMALLINT NOT NULL DEFAULT 0 CHECK (paid_chen_pei IN (0,1)),
        archived            SMALLINT NOT NULL DEFAULT 0,
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL,
        device_id           TEXT NOT NULL,
        batch_no            INTEGER,
        contract_id         TEXT REFERENCES contract(id),
        note                TEXT NOT NULL DEFAULT '',
        area                TEXT NOT NULL DEFAULT '甘肃电信' CHECK (area IN ('甘肃电信','安徽铁通')),
        version             INTEGER NOT NULL DEFAULT 1,
        seq                 BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE UNIQUE INDEX uq_project_name ON project(name) WHERE archived = 0;
      CREATE INDEX idx_project_contract_no ON project(contract_no);
      CREATE INDEX idx_project_contract_id ON project(contract_id);
      CREATE INDEX idx_project_created ON project(created_at);

      -- 项目入账记录：qx_received=企信收到钱(收入) / paid_subcontractor=支付下家(支出) / paid_chen_pei=支付陈沛(支出)
      -- 同一项目同一类型同时只能有一条有效（active = 1）记录
      CREATE TABLE project_posting (
        id          TEXT PRIMARY KEY,
        project_id  TEXT NOT NULL REFERENCES project(id),
        kind        TEXT NOT NULL CHECK (kind IN ('qx_received','paid_subcontractor','paid_chen_pei')),
        tx_id       TEXT NOT NULL REFERENCES tx(id),
        active      SMALLINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
        created_at  TEXT NOT NULL,
        reverted_at TEXT
      );
      CREATE UNIQUE INDEX uq_project_posting_active ON project_posting(project_id, kind) WHERE active = 1;
      CREATE INDEX idx_project_posting_tx ON project_posting(tx_id);

      -- 地市字典：按区域维护，项目的 region（地市）仍存名称文本，字典只用于下拉选择与统一维护
      CREATE TABLE region (
        id         TEXT PRIMARY KEY,
        area       TEXT NOT NULL CHECK (area IN ('甘肃电信','安徽铁通')),
        name       TEXT NOT NULL,
        archived   SMALLINT NOT NULL DEFAULT 0 CHECK (archived IN (0,1)),
        created_at TEXT NOT NULL,
        seq        BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE UNIQUE INDEX uq_region_area_name ON region(area, name);

      -- 审计日志：追加写入，不修改不删除
      CREATE TABLE audit_log (
        id         TEXT PRIMARY KEY,
        entity     TEXT NOT NULL,
        entity_id  TEXT NOT NULL,
        action     TEXT NOT NULL,
        payload    TEXT NOT NULL DEFAULT '{}',
        device_id  TEXT NOT NULL,
        created_at TEXT NOT NULL,
        seq        BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE INDEX idx_audit_entity ON audit_log(entity, entity_id);
      CREATE INDEX idx_audit_created ON audit_log(created_at);

      -- 内置往来单位（不可编辑/删除，列表中排在最前）：上海院、王荣霞、博越、锐辰、陈沛
      INSERT INTO counterparty (id, name, archived, created_at, builtin, sort_order) VALUES
        (gen_random_uuid()::text, '上海院', 0, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 1, 1),
        (gen_random_uuid()::text, '王荣霞', 0, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 1, 2),
        (gen_random_uuid()::text, '博越',   0, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 1, 3),
        (gen_random_uuid()::text, '锐辰',   0, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 1, 4),
        (gen_random_uuid()::text, '陈沛',   0, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 1, 5);
    `
  },
  {
    // 多用户改造·第二期：用户 / 会话 / 审计操作人。
    // 业务表的 device_id 列不改名：新数据里它存「最后操作人的用户 id」（旧数据仍是设备标识，不迁移）。
    version: 2,
    name: 'users_sessions_audit_actor',
    sql: `
      -- 用户：固定角色 admin（管理员）/ user（用户）；停用 = active 0（不物理删除，审计里仍引用其 id）
      CREATE TABLE app_user (
        id                TEXT PRIMARY KEY,
        username          TEXT NOT NULL,
        display_name      TEXT NOT NULL,
        role              TEXT NOT NULL CHECK (role IN ('admin','user')),
        password_hash     TEXT NOT NULL,
        active            SMALLINT NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
        failed_attempts   INTEGER NOT NULL DEFAULT 0,
        locked_until      TEXT,
        created_at        TEXT NOT NULL,
        updated_at        TEXT NOT NULL,
        version           INTEGER NOT NULL DEFAULT 1,
        seq               BIGINT GENERATED ALWAYS AS IDENTITY
      );
      -- 用户名不区分大小写唯一（含已停用的，避免重名后审计混淆）
      CREATE UNIQUE INDEX uq_app_user_username ON app_user(lower(username));

      -- 登录会话：refresh token 只存哈希；每次刷新轮换（旧 token 再次出现 = 被盗用，整条会话作废）
      CREATE TABLE auth_session (
        id              TEXT PRIMARY KEY,
        user_id         TEXT NOT NULL REFERENCES app_user(id),
        refresh_hash    TEXT NOT NULL,
        prev_hash       TEXT,                      -- 上一个 refresh token 的哈希：用来识别重放
        created_at      TEXT NOT NULL,
        last_used_at    TEXT NOT NULL,
        expires_at      TEXT NOT NULL,
        revoked_at      TEXT,
        user_agent      TEXT NOT NULL DEFAULT '',
        seq             BIGINT GENERATED ALWAYS AS IDENTITY
      );
      CREATE UNIQUE INDEX uq_auth_session_refresh ON auth_session(refresh_hash);
      CREATE INDEX idx_auth_session_prev ON auth_session(prev_hash);
      CREATE INDEX idx_auth_session_user ON auth_session(user_id) WHERE revoked_at IS NULL;

      -- 审计：增加操作人（用户名是快照，用户改名 / 停用后审计仍可读）
      ALTER TABLE audit_log ADD COLUMN actor_id   TEXT NOT NULL DEFAULT '';
      ALTER TABLE audit_log ADD COLUMN actor_name TEXT NOT NULL DEFAULT '';
      CREATE INDEX idx_audit_actor ON audit_log(actor_id);
    `
  },
  {
    version: 3,
    name: 'auth_session_device',
    sql: `
      -- 客户端生成并保存的随机设备标识（只用于去重：同一设备再次登录时撤销它的旧会话），不是安全凭证。
      -- 旧会话没有设备标识，取空串（空串表示「未知设备」，不参与去重）。
      ALTER TABLE auth_session ADD COLUMN device_id TEXT NOT NULL DEFAULT '';
      CREATE INDEX idx_auth_session_device ON auth_session(user_id, device_id) WHERE revoked_at IS NULL AND device_id <> '';
    `
  },
  {
    // 界面把 username 称为「账号」、display_name 称为「用户名」；「用户名」也要不区分大小写唯一，登录时两者都可用。
    // 旧库里可能已有重名的显示名：同名的保留最早创建的一个，其余改成「显示名_账号」。
    // 极端情况下改名结果仍与别人冲突（如已有人叫「张三_zs」），则退而用「显示名_账号_序号」，序号 seq 全表唯一，一定不再重复。
    version: 4,
    name: 'app_user_display_name_unique',
    sql: `
      UPDATE app_user u
         SET display_name = u.display_name || '_' || u.username
       WHERE EXISTS (
         SELECT 1 FROM app_user o
          WHERE lower(o.display_name) = lower(u.display_name)
            AND (o.created_at, o.seq) < (u.created_at, u.seq)
       );
      UPDATE app_user u
         SET display_name = u.display_name || '_' || u.seq
       WHERE EXISTS (
         SELECT 1 FROM app_user o
          WHERE lower(o.display_name) = lower(u.display_name)
            AND o.seq < u.seq
       );
      CREATE UNIQUE INDEX uq_app_user_display_name ON app_user(lower(display_name));
    `
  }
];
