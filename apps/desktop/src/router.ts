import { PROJECT_AREA_KEYS } from '@fm/shared';
import { createRouter, createWebHashHistory } from 'vue-router';

/** 路径里的区域标识（gansu | anhui），用于限定 :areaKey 参数；默认区域 = 甘肃电信（原有功能所在） */
const AREA_KEY_PATTERN = Object.values(PROJECT_AREA_KEYS).join('|');
const DEFAULT_AREA_KEY = PROJECT_AREA_KEYS['甘肃电信'];

// Tauri 打包后使用 file/自定义协议，hash 路由最稳妥
export const router = createRouter({
  history: createWebHashHistory(),
  routes: [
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
    // 兼容旧路径
    { path: '/accounts', redirect: '/settings/accounts' }
  ]
});
