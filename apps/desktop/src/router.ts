import { PROJECT_AREA_KEYS } from '@fm/shared';
import { createRouter, createWebHashHistory } from 'vue-router';

/** 路径里的区域标识（gansu | anhui），用于限定 :areaKey 参数；默认区域 = 甘肃电信（原有功能所在） */
const AREA_KEY_PATTERN = Object.values(PROJECT_AREA_KEYS).join('|');
const DEFAULT_AREA_KEY = PROJECT_AREA_KEYS['甘肃电信'];

// Tauri 打包后使用 file/自定义协议，hash 路由最稳妥
export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
    // 登录页：不需要登录；其余页面都要登录（见下方 beforeEach 守卫），用户管理 / 审计日志另外要求 user:manage 权限
    { path: '/login', name: 'login', component: () => import('@/views/LoginView.vue'), meta: { title: '登录', public: true } },
    { path: '/', redirect: '/overview' },
    { path: '/overview', name: 'overview', component: () => import('@/views/OverviewView.vue'), meta: { title: '总览' } },
    // 「项目管理」是三级菜单：区域（甘肃电信 / 安徽铁通）→ 正在结算中 / 未结算项目 / 存档。
    // 所有项目页的路径都带区域前缀 /projects/:areaKey/...（areaKey = gansu | anhui，见 shared 的 PROJECT_AREA_KEYS），
    // 页面按区域只展示 project.area 等于该区域的项目；路由名在两个区域下相同，靠 areaKey 参数区分。
    // 正在结算中是多层级结构：批次管理 → 合同管理 → 项目进度（编辑项目是项目进度页里的弹窗），
    // 其所有层级页面都用 meta.menuKind = 'settled' + 路径里的区域标识合成菜单 index（见 App.vue 的 activeMenu）来高亮「正在结算中」。
    // 存档与它结构完全一致，复用同样三个页面组件，只是 meta.sealed = true（整批只读），菜单高亮「存档」。
    { path: '/projects', redirect: `/projects/${DEFAULT_AREA_KEY}/batches` },
    // 兼容旧路径（无区域前缀）：一律落到甘肃电信（原有功能都在甘肃电信下）
    { path: '/projects/settled', redirect: `/projects/${DEFAULT_AREA_KEY}/batches` },
    { path: '/projects/batches', redirect: `/projects/${DEFAULT_AREA_KEY}/batches` },
    { path: '/projects/batches/:batchId', redirect: (to) => `/projects/${DEFAULT_AREA_KEY}/batches/${to.params.batchId}` },
    {
      path: '/projects/batches/:batchId/contracts/:contractId',
      redirect: (to) => `/projects/${DEFAULT_AREA_KEY}/batches/${to.params.batchId}/contracts/${to.params.contractId}`
    },
    { path: '/projects/unsettled', redirect: `/projects/${DEFAULT_AREA_KEY}/unsettled` },
    { path: '/projects/archive', redirect: `/projects/${DEFAULT_AREA_KEY}/archive` },
    { path: '/projects/archive/:batchId', redirect: (to) => `/projects/${DEFAULT_AREA_KEY}/archive/${to.params.batchId}` },
    {
      path: '/projects/archive/:batchId/contracts/:contractId',
      redirect: (to) => `/projects/${DEFAULT_AREA_KEY}/archive/${to.params.batchId}/contracts/${to.params.contractId}`
    },
    { path: `/projects/:areaKey(${AREA_KEY_PATTERN})`, redirect: (to) => `/projects/${to.params.areaKey}/batches` },
    {
      path: `/projects/:areaKey(${AREA_KEY_PATTERN})/batches`,
      name: 'batches',
      component: () => import('@/views/BatchesView.vue'),
      meta: { title: '批次管理', menuKind: 'settled' }
    },
    {
      path: `/projects/:areaKey(${AREA_KEY_PATTERN})/batches/:batchId`,
      name: 'contracts',
      component: () => import('@/views/ContractsView.vue'),
      meta: { title: '合同管理', menuKind: 'settled' }
    },
    {
      path: `/projects/:areaKey(${AREA_KEY_PATTERN})/batches/:batchId/contracts/:contractId`,
      name: 'projects',
      component: () => import('@/views/ProjectsView.vue'),
      meta: { title: '项目进度', menuKind: 'settled' }
    },
    {
      path: `/projects/:areaKey(${AREA_KEY_PATTERN})/unsettled`,
      name: 'unsettled-projects',
      component: () => import('@/views/UnsettledProjectsView.vue'),
      meta: { title: '未结算项目', menuKind: 'unsettled' }
    },
    {
      path: `/projects/:areaKey(${AREA_KEY_PATTERN})/archive`,
      name: 'archive-batches',
      component: () => import('@/views/BatchesView.vue'),
      meta: { title: '批次管理', menuKind: 'archive', sealed: true }
    },
    {
      path: `/projects/:areaKey(${AREA_KEY_PATTERN})/archive/:batchId`,
      name: 'archive-contracts',
      component: () => import('@/views/ContractsView.vue'),
      meta: { title: '合同管理', menuKind: 'archive', sealed: true }
    },
    {
      path: `/projects/:areaKey(${AREA_KEY_PATTERN})/archive/:batchId/contracts/:contractId`,
      name: 'archive-projects',
      component: () => import('@/views/ProjectsView.vue'),
      meta: { title: '项目进度', menuKind: 'archive', sealed: true }
    },
    { path: '/transactions', name: 'transactions', component: () => import('@/views/TransactionsView.vue'), meta: { title: '记账流水' } },
    { path: '/import', name: 'import', component: () => import('@/views/ImportView.vue'), meta: { title: 'Excel 导入' } },
    // 「设置」菜单：账户管理、区域管理都归在它下面（菜单 index 即路径，/settings 本身只是分组，不是页面）
    { path: '/settings', redirect: '/settings/accounts' },
    { path: '/settings/accounts', name: 'accounts', component: () => import('@/views/AccountsView.vue'), meta: { title: '账户管理' } },
    { path: '/settings/regions', name: 'regions', component: () => import('@/views/RegionsView.vue'), meta: { title: '区域管理' } },
    { path: '/settings/users', name: 'users', component: () => import('@/views/UsersView.vue'), meta: { title: '用户管理', permission: 'user:manage' } },
    { path: '/settings/audit', name: 'audit', component: () => import('@/views/AuditView.vue'), meta: { title: '操作日志', permission: 'user:manage' } },
    { path: '/settings/backup', name: 'backup', component: () => import('@/views/BackupView.vue'), meta: { title: '数据库备份', permission: 'user:manage' } },
    // 兼容旧路径
    { path: '/accounts', redirect: '/settings/accounts' }
  ]
});

/**
 * 登录守卫：
 * - 未登录访问任何非 public 页面 -> 跳到 /login（记住原目标，登录后回来）；
 * - 已登录访问 /login -> 回首页；
 * - 页面声明了 meta.permission 而当前角色没有 -> 回首页（菜单本来就不显示，这里防直接输地址）。
 * 注意：这只是界面层的体验控制；真正的权限校验永远在后端（每个接口都校验），不能只靠它。
 */
import { useAuthStore } from '@/stores/auth';
router.beforeEach(async (to) => {
  const auth = useAuthStore();
  // 首次导航要等启动时的登录恢复完成（App.vue 的 boot），否则已登录用户会先被送到登录页再弹回来
  await auth.restored;
  if (to.meta.public) return auth.isLoggedIn && to.name === 'login' ? { path: '/' } : true;
  // 默认入口（/ 与 /overview，即用户没指定具体页面）不记 redirect，登录页 URL 保持干净；其他页面记住，登录后回来
  if (!auth.isLoggedIn) return { name: 'login', query: to.fullPath === '/' || to.fullPath === '/overview' ? {} : { redirect: to.fullPath } };
  const need = to.meta.permission as Parameters<typeof auth.can>[0] | undefined;
  if (need && !auth.can(need)) return { path: '/' };
  return true;
});