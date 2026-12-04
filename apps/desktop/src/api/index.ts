import type {
  Account,
  ActiveAccountType,
  AuthResult,
  CurrentUser,
  UserAccount,
  UserRole,
  Batch,
  BatchAttachment,
  BatchInput,
  Category,
  Contract,
  ContractDetail,
  Counterparty,
  CreateContractInput,
  CreateProjectInput,
  CreateTransactionInput,
  ImportBatch,
  ImportPreviewResult,
  OverviewSummary,
  PeriodSummary,
  Project,
  ProjectArea,
  ProjectImportPreview,
  ProjectImportResult,
  Region,
  Transaction,
  TransactionAttachment,
  UpdateContractInput,
  UpdateProjectInput,
  BatchRecalcItem,
  BatchRecalcResult,
  TransactionSubType,
  TransactionType
} from '@fm/shared';
import { del, get, patch, post, upload } from './http';

/** 乐观锁：所有修改 / 归档 / 删除都必须带上打开编辑页时拿到的 version（缺失后端返回 400，过期返回 409 VERSION_CONFLICT） */
type WithVersion<T> = T & { version: number };

import { getDeviceId, openFileWithSystem, saveFileWithSystem } from './backend';

export { buildTimeServerUrl, getSavedServerUrl, isTauri, resolveBackendBase, saveServerUrl } from './backend';
export { setBaseUrl, isVersionConflict } from './http';

export interface TransactionFilter {
  accountId?: string;
  type?: TransactionType;
  categoryId?: string;
  /** 借款/贷款的分类（子类型） */
  subType?: TransactionSubType;
  counterpartyId?: string;
  from?: string;
  to?: string;
  keyword?: string;
  limit?: number;
  offset?: number;
}

export interface TransactionSummary {
  income: number;
  expense: number;
  /** 企信借别人钱（净额：借出 − 别人还钱） */
  borrow: number;
  /** 贷款（净额：贷款 − 还贷） */
  loan: number;
  profit: number;
  count: number;
}

export const api = {
  health: () => get<{ ok: boolean }>('/api/health'),

  accounts: {
    list: () => get<Account[]>('/api/accounts'),
    create: (body: {
      name: string;
      type: ActiveAccountType;
      openingBalance: number;
      bankName?: string;
      accountNo?: string;
      note?: string;
    }) =>
      post<Account>('/api/accounts', body),
    update: (
      id: string,
      body: WithVersion<Partial<{
        name: string;
        type: ActiveAccountType;
        bankName: string;
        accountNo: string;
        note: string;
      }>>
    ) =>
      patch<Account>(`/api/accounts/${id}`, body),
    archive: (id: string, version: number) => post<Account>(`/api/accounts/${id}/archive`, { version })
  },

  categories: {
    list: () => get<Category[]>('/api/categories'),
    create: (body: { name: string; kind: 'income' | 'expense' }) => post<Category>('/api/categories', body),
    update: (id: string, body: WithVersion<{ name: string }>) => patch<Category>(`/api/categories/${id}`, body),
    remove: (id: string, version: number) => del<{ movedTransactions: number }>(`/api/categories/${id}`, { version })
  },

  /** 区域管理：按区域维护的地市字典（区域本身固定） */
  regions: {
    list: (area?: ProjectArea) => get<Region[]>(area ? `/api/regions?area=${encodeURIComponent(area)}` : '/api/regions'),
    create: (body: { area: ProjectArea; name: string }) => post<Region>('/api/regions', body),
    /** 重命名：后端同步更新同区域下使用该地市的项目 */
    update: (id: string, body: { name: string }) => patch<Region & { updatedProjects: number }>(`/api/regions/${id}`, body),
    /** 归档式删除：项目上已有的地市文本不变 */
    remove: (id: string) => del<{ usedByProjects: number }>(`/api/regions/${id}`)
  },

  counterparties: {
    list: () => get<Counterparty[]>('/api/counterparties'),
    create: (body: { name: string }) => post<Counterparty>('/api/counterparties', body),
    update: (id: string, body: WithVersion<{ name: string }>) => patch<Counterparty>(`/api/counterparties/${id}`, body),
    remove: (id: string, version: number) => del<{ unlinkedTransactions: number }>(`/api/counterparties/${id}`, { version })
  },

  batches: {
    /**
     * sealed = false → 正在结算中的批次；true → 存档的批次；省略 = 全部。
     * area：只取该区域的批次（甘肃电信按批次号、安徽铁通按年份）；省略 = 全部区域。
     */
    list: (sealed?: boolean, area?: ProjectArea) => {
      const q = new URLSearchParams();
      if (sealed !== undefined) q.set('sealed', String(sealed));
      if (area) q.set('area', area);
      const qs = q.toString();
      return get<Batch[]>(qs ? `/api/batches?${qs}` : '/api/batches');
    },
    get: (id: string) => get<Batch>(`/api/batches/${id}`),
    /**
     * 存档：手动挑选若干批次。存档时后端再校验一次（批次下所有项目的企信收到钱/支付下家/支付陈沛都为是），
     * 不满足则整体拒绝（409，message 里指出是哪个项目缺哪一步）。
     */
    seal: (batches: Array<{ id: string; version: number }>) => post<Batch[]>('/api/batches/seal', { batches }),
    /** 取消存档：批次放回正在结算中 */
    unseal: (id: string, version: number) => post<Batch>(`/api/batches/${id}/unseal`, { version }),
    create: (body: BatchInput) => post<Batch>('/api/batches', body),
    update: (id: string, body: WithVersion<BatchInput>) => patch<Batch>(`/api/batches/${id}`, body),
    /** 「删除」：后端只归档；批次下还有合同时会被拒绝 */
    remove: (id: string, version: number) => post<Batch>(`/api/batches/${id}/archive`, { version }),
    /** 给批次上传一个相关文件（图片/PDF/其他），单个不超过 20 MB */
    addAttachment: (batchId: string, file: File) => upload<BatchAttachment>(`/api/batches/${batchId}/attachments`, file),
    /** 「删除」文件：后端只做软删除（保留记录与磁盘文件），列表中不再出现 */
    removeAttachment: (id: string) => post<BatchAttachment>(`/api/batch-attachments/${id}/remove`),
    /** 用系统默认程序打开 */
    openAttachment: async (a: Pick<BatchAttachment, 'id' | 'fileName'>) => {
      const blob = await get<Blob>(`/api/batch-attachments/${a.id}/file`);
      await openFileWithSystem(blob, a.fileName);
    },
    /** 下载到用户选择的位置；返回 false 表示用户取消 */
    downloadAttachment: async (a: Pick<BatchAttachment, 'id' | 'fileName'>) =>
      saveFileWithSystem(await get<Blob>(`/api/batch-attachments/${a.id}/file`), a.fileName)
  },

  contracts: {
    /** 传 batchId 只取该批次下的合同；传 area 只取属于该区域批次的合同 */
    list: (batchId?: string, area?: ProjectArea) => {
      const q = new URLSearchParams();
      if (batchId) q.set('batchId', batchId);
      if (area) q.set('area', area);
      const qs = q.toString();
      return get<Contract[]>(qs ? `/api/contracts?${qs}` : '/api/contracts');
    },
    get: (id: string) => get<ContractDetail>(`/api/contracts/${id}`),
    create: (body: CreateContractInput) => post<ContractDetail>('/api/contracts', body),
    update: (id: string, body: UpdateContractInput) => patch<ContractDetail>(`/api/contracts/${id}`, body),
    archive: (id: string, version: number) => post<Contract>(`/api/contracts/${id}/archive`, { version })
  },
  projects: {
    /**
     * 项目只有一张表，是否结算由项目的「合同」字段是否有值区分：
     * settled = true → 已结算项目表（已归入合同）；settled = false → 未结算项目表（未归入合同）；省略 = 全部。
     * 传 contractId 只取该合同下的项目。
     */
    list: (opts: { contractId?: string; settled?: boolean; area?: ProjectArea } = {}) => {
      const q = new URLSearchParams();
      if (opts.contractId) q.set('contractId', opts.contractId);
      if (opts.settled !== undefined) q.set('settled', String(opts.settled));
      if (opts.area) q.set('area', opts.area);
      const qs = q.toString();
      return get<Project[]>(qs ? `/api/projects?${qs}` : '/api/projects');
    },
    /** 项目里已出现过的地市（去重）。项目表单的地市下拉改用 api.regions.list(area)（区域管理里维护的字典） */
    regions: () => get<string[]>('/api/projects/regions'),
    get: (id: string) => get<Project>(`/api/projects/${id}`),
    /** 新建项目：不归属合同（出现在未结算项目表）、企信收到钱 = 否 */
    create: (body: CreateProjectInput) => post<Project>('/api/projects', body),
    update: (id: string, body: UpdateProjectInput) => patch<Project>(`/api/projects/${id}`, body),
    /** 批量重算金额：已入账字段会同步调整对应流水的金额并在流水备注留下记录；整批同一事务 */
    batchRecalc: (items: BatchRecalcItem[]) => post<BatchRecalcResult>('/api/projects/batch-recalc', { items }),
    /** 「删除」：后端只归档，不物理删除 */
    archive: (id: string, version: number) => post<Project>(`/api/projects/${id}/archive`, { version }),
    /** 下载项目导入模板：带登录态取回后交给系统另存为（不能直接用链接导航，那样不带 token 会 401） */
    downloadImportTemplate: async () => saveFileWithSystem(await get<Blob>('/api/projects/import/template'), '项目导入模板.xlsx'),
    importPreview: (file: File) => upload<ProjectImportPreview>('/api/projects/import/preview', file),
    importCommit: (file: File) => upload<ProjectImportResult>('/api/projects/import/commit', file)
  },

  transactions: {
    list: (filter: TransactionFilter = {}) =>
      get<{ items: Transaction[]; total: number }>('/api/transactions', { ...filter }),
    /** 与 list 同样的筛选条件（忽略分页）下的收入/支出/盈亏合计，单位：分 */
    summary: (filter: TransactionFilter = {}) =>
      get<TransactionSummary>('/api/transactions/summary', { ...filter, limit: undefined, offset: undefined }),
    create: (body: CreateTransactionInput) => post<Transaction>('/api/transactions', body),
    /** 编辑：全部字段整体提交；附件的增删走 removeAttachment / addAttachment */
    update: (id: string, body: WithVersion<CreateTransactionInput>) => patch<Transaction>(`/api/transactions/${id}`, body),
    /** 删除：后端物理删除（分录、附件一并删除） */
    remove: (id: string, version: number) => del<{ ok: boolean }>(`/api/transactions/${id}`, { version }),
    /** 给流水上传一个相关文件（图片/PDF/其他），单个不超过 20 MB */
    addAttachment: (txId: string, file: File) =>
      upload<TransactionAttachment>(`/api/transactions/${txId}/attachments`, file),
    /** 「删除」文件：后端只做软删除（保留记录与磁盘文件），列表中不再出现 */
    removeAttachment: (id: string) => post<TransactionAttachment>(`/api/attachments/${id}/remove`)
  },

  attachments: {
    /** 用系统默认程序打开（图片/PDF/Excel/Word 等都交给对应软件），不会触发下载 */
    open: async (a: Pick<TransactionAttachment, 'id' | 'fileName'>) => {
      const blob = await get<Blob>(`/api/attachments/${a.id}/file`);
      await openFileWithSystem(blob, a.fileName);
    },
    /** 下载到用户选择的位置（系统「另存为」对话框）；返回 false 表示用户取消 */
    download: async (a: Pick<TransactionAttachment, 'id' | 'fileName'>) =>
      saveFileWithSystem(await get<Blob>(`/api/attachments/${a.id}/file`), a.fileName)
  },

  overview: {
    summary: () => get<OverviewSummary>('/api/overview'),
    /** 指定时间段（含首尾，缺省一端不限）的收支统计与去向 */
    period: (range: { from?: string; to?: string }) => get<PeriodSummary>('/api/overview/period', range),
    integrity: () => get<{ ok: boolean; brokenTransactions: string[] }>('/api/overview/integrity')
  },

  /** 认证：登录 / 刷新 / 登出不走自动刷新（auth: false），避免 401 时递归刷新 */
  auth: {
    login: (username: string, password: string, returnRefreshToken: boolean) =>
      // deviceId：本机随机标识，服务器据此在同一设备重复登录时撤销旧会话（见 backend.ts 的 getDeviceId）
      post<AuthResult>('/api/auth/login', { username, password, returnRefreshToken, deviceId: getDeviceId() }, { auth: false }),
    refresh: (refreshToken?: string) =>
      post<AuthResult>('/api/auth/refresh', refreshToken ? { refreshToken } : {}, { auth: false }),
    logout: (refreshToken?: string) => post<{ ok: boolean }>('/api/auth/logout', refreshToken ? { refreshToken } : {}, { auth: false }),
    me: () => get<CurrentUser>('/api/auth/me'),
    /** 修改自己的用户名（displayName） */
    updateMe: (displayName: string) => patch<CurrentUser>('/api/auth/me', { displayName }),
    changePassword: (oldPassword: string, newPassword: string) =>
      post<{ ok: boolean }>('/api/auth/change-password', { oldPassword, newPassword })
  },

  /** 用户管理（仅管理员） */
  users: {
    list: () => get<UserAccount[]>('/api/users'),
    create: (body: { username: string; displayName: string; role: UserRole; password: string }) => post<UserAccount>('/api/users', body),
    update: (id: string, body: { version: number; displayName?: string; role?: UserRole; active?: boolean }) =>
      patch<UserAccount>(`/api/users/${id}`, body),
    resetPassword: (id: string, version: number, newPassword: string) =>
      post<{ ok: boolean }>(`/api/users/${id}/reset-password`, { version, newPassword }),
    /** 手动解锁被连续输错密码锁住的账号 */
    unlock: (id: string) => post<UserAccount>(`/api/users/${id}/unlock`)
  },

  /** 审计日志（仅管理员，只读） */
  audit: {
    list: (q: { entity?: string; entityId?: string; actorId?: string; action?: string; from?: string; to?: string; limit?: number; offset?: number } = {}) =>
      get<{ total: number; items: AuditEntry[] }>('/api/audit', { ...q })
  },

  /** 数据库备份（仅管理员）：备份由服务器上的 backup 容器产生，这里只列出、下载、请求立即备份 */
  backups: {
    list: () => get<BackupStatus>('/api/backups'),
    /** 请求备份容器立刻备份一次（异步，稍后刷新列表即可看到新文件） */
    run: () => post<{ requestId: string }>('/api/backups/run'),
    /** 下载一个备份文件：带登录态取回再交给系统保存（不能用链接直接导航，会 401） */
    download: async (name: string) => saveFileWithSystem(await get<Blob>(`/api/backups/${encodeURIComponent(name)}/file`), name),
    /** 恢复进度（页面轮询）。恢复成功后当前登录会话可能随备份被换掉，此时会收到 401，页面按「需要重新登录」处理 */
    restoreStatus: () => get<RestoreStatus>('/api/backups/restore'),
    /** 上传一份本机下载的备份（.dump），返回 uploadId，再用它发起恢复 */
    uploadForRestore: (file: File) => upload<{ uploadId: string; size: number }>('/api/backups/restore/upload', file),
    /** 发起恢复：source=existing 时 file 是服务器上的备份文件名；source=upload 时是上传得到的 uploadId。confirm 必须等于页面提示的确认词 */
    restore: (body: { source: 'existing' | 'upload'; file: string; confirm: string }) => post<{ requestId: string }>('/api/backups/restore', body)
  },

  imports: {
    /** 下载流水导入模板（同上，走带登录态的请求） */
    downloadTemplate: async () => saveFileWithSystem(await get<Blob>('/api/imports/template'), '流水导入模板.xlsx'),
    list: () => get<ImportBatch[]>('/api/imports'),
    preview: (file: File) => upload<ImportPreviewResult>('/api/imports/preview', file),
    commit: (file: File, skipDuplicates: boolean) =>
      upload<ImportBatch>('/api/imports/commit', file, { skipDuplicates: String(skipDuplicates) }),
    revert: (id: string) => post<ImportBatch>(`/api/imports/${id}/revert`)
  }
};

/** 一个备份文件：database = 数据库（.dump），attachments = 附件打包（.tar.gz，仅未使用 OSS 时有） */
export interface BackupFile {
  name: string;
  kind: 'database' | 'attachments';
  size: number;
  createdAt: string;
}

export interface BackupStatus {
  /** false = 服务器没有配置 FM_BACKUP_DIR（未启用备份功能） */
  enabled: boolean;
  files: BackupFile[];
}

export type RestorePhase = 'queued' | 'validating' | 'snapshotting' | 'restoring' | 'verifying' | 'swapping' | 'done' | 'failed';

export interface RestoreStatus {
  enabled: boolean;
  /** 当前是否有一次恢复在进行或排队 */
  running: boolean;
  /** 最近一次恢复的状态；从没恢复过为 null */
  last: { phase: RestorePhase; message: string; at: string } | null;
  /** 页面上必须原样输入的确认词 */
  confirmText: string;
  /** 上传备份的大小上限（字节） */
  maxUploadBytes: number;
}

/** 审计日志一条（旧数据没有操作人，actorName 为空串） */
export interface AuditEntry {
  id: string;
  entity: string;
  entityId: string;
  action: string;
  payload: unknown;
  actorId: string;
  actorName: string;
  createdAt: string;
}
