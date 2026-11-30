<script setup lang="ts">
import { PROJECT_AREAS } from '@fm/shared';
import { ElMessage } from 'element-plus';
import { computed, onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, getBackendError, getLogPath, resolveBackendBase, revealLog, setBaseUrl, waitBackendReady } from '@/api';
import { useBaseStore } from '@/stores/base';
import { areaKeyOf, areaOfKey, projectMenuIndex, PROJECT_MENU_ROUTE, type ProjectMenuKind } from '@/utils/projectRoutes';

const route = useRoute();
const router = useRouter();
const base = useBaseStore();

const ready = ref(false);
const failed = ref(false);
const failMessage = ref('后端服务未能启动，请重启应用');
/** 后端日志文件路径（发布版才有），失败页展示给用户，方便把日志发给开发者 */
const logPath = ref<string | null>(null);

async function openLog() {
  try {
    await revealLog();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e));
  }
}

/**
 * 启动流程：
 * 1. 向 Tauri 取后端地址（发布版端口是随机的）
 * 2. 等 Rust 发出 backend-ready 事件（端口可连接）
 * 3. 再用 /api/health 确认 HTTP 层真的可用（端口通不等于 Fastify 已完成路由注册）
 */
async function boot() {
  failed.value = false;
  ready.value = false;
  try {
    setBaseUrl(await resolveBackendBase());
    if (!(await waitBackendReady())) {
      // 优先显示 Rust 侧记录的真实原因（进程提前退出、文件缺失、端口被拦截等）
      throw new Error((await getBackendError()) ?? '等待后端启动超时，请检查后端日志');
    }
    // 端口就绪后 HTTP 层几乎立刻可用，这里只做短重试兜底
    for (let i = 0; ; i++) {
      try {
        if ((await api.health()).ok) break;
      } catch (e) {
        if (i >= 10) throw e;
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    await base.loadAll();
    ready.value = true;
  } catch (e) {
    failMessage.value = e instanceof Error ? e.message : String(e);
    logPath.value = await getLogPath();
    failed.value = true;
  }
}

onMounted(boot);

interface MenuLeaf {
  path: string;
  title: string;
}
interface MenuItem {
  path: string;
  title: string;
  icon: string;
  /** 有 children 时渲染为二级菜单，path 仅作为 el-sub-menu 的唯一 index；子项自己也可以有 children（三级菜单） */
  children?: (MenuLeaf & { children?: MenuLeaf[] })[];
}
// 「项目管理」是三级菜单：区域（甘肃电信 / 安徽铁通）→ 正在结算中（批次 → 合同 → 项目 多层级页面，层级之间靠表格内点击与顶部面包屑切换）、
// 未结算项目（总表）、存档（结构与正在结算中一致，但整批只读；批次下所有项目都走完全部流程后才能手动存档）。
// 两个区域的页面完全一致，只展示 project.area 等于该区域的项目。
const projectAreaMenus = PROJECT_AREAS.map((a) => ({
  path: `/projects/${areaKeyOf(a)}`,
  title: a,
  children: [
    { path: projectMenuIndex(a, 'settled'), title: '正在结算中' },
    { path: projectMenuIndex(a, 'unsettled'), title: '未结算项目' },
    { path: projectMenuIndex(a, 'archive'), title: '存档' }
  ]
}));
const menus: MenuItem[] = [
  { path: '/overview', title: '总览', icon: 'DataBoard' },
  { path: '/projects', title: '项目管理', icon: 'Briefcase', children: projectAreaMenus },
  { path: '/transactions', title: '记账流水', icon: 'Tickets' },
  { path: '/import', title: 'Excel 导入', icon: 'Upload' },
  // 「设置」放在最下面：账户管理、区域管理（维护区域下的地市字典）
  {
    path: '/settings',
    title: '设置',
    icon: 'Setting',
    children: [
      { path: '/settings/accounts', title: '账户管理' },
      { path: '/settings/regions', title: '区域管理' }
    ]
  }
];

/** 展开的菜单：项目管理 + 两个区域 + 设置 */
const openeds = ['/projects', ...projectAreaMenus.map((m) => m.path), '/settings'];

/**
 * 当前高亮的菜单 index。项目页（批次 / 合同 / 项目层级页共用一个菜单项）由 meta.menuKind + 路径里的区域标识合成，
 * 其余页面用路由 path。
 */
const activeMenu = computed(() => {
  const kind = route.meta.menuKind as ProjectMenuKind | undefined;
  const area = areaOfKey(route.params.areaKey);
  return kind && area ? projectMenuIndex(area, kind) : route.path;
});

/** 菜单项点击：项目管理的子菜单 index 不是真实路径，按「区域 + 类型」转成路由名跳转；其余菜单直接走 path */
function onMenuSelect(index: string) {
  const [, , key, kind] = index.split('/');
  if (index.startsWith('/projects/') && areaOfKey(key) && kind && kind in PROJECT_MENU_ROUTE) {
    return router.push({ name: PROJECT_MENU_ROUTE[kind as ProjectMenuKind], params: { areaKey: key } });
  }
  return router.push(index);
}
</script>

<template>
  <el-container style="height: 100%">
    <el-aside width="200px" style="background: #1f2d3d">
      <div style="color: #fff; font-size: 22px; font-weight: 600; padding: 20px 16px; white-space: nowrap">财务及项目管理</div>
      <el-menu
        :default-active="activeMenu"
        :default-openeds="openeds"
        background-color="#1f2d3d"
        text-color="#bfcbd9"
        active-text-color="#409eff"
        @select="onMenuSelect"
      >
        <template v-for="m in menus" :key="m.path">
          <el-sub-menu v-if="m.children" :index="m.path">
            <template #title>
              <el-icon><component :is="m.icon" /></el-icon>
              <span>{{ m.title }}</span>
            </template>
            <template v-for="c in m.children" :key="c.path">
              <el-sub-menu v-if="c.children" :index="c.path">
                <template #title>
                  <span>{{ c.title }}</span>
                </template>
                <el-menu-item v-for="leaf in c.children" :key="leaf.path" :index="leaf.path">{{ leaf.title }}</el-menu-item>
              </el-sub-menu>
              <el-menu-item v-else :index="c.path">{{ c.title }}</el-menu-item>
            </template>
          </el-sub-menu>
          <el-menu-item v-else :index="m.path">
            <el-icon><component :is="m.icon" /></el-icon>
            <span>{{ m.title }}</span>
          </el-menu-item>
        </template>
      </el-menu>
    </el-aside>
    <el-container>
      <el-header style="background: #fff; display: flex; align-items: center; border-bottom: 1px solid #e4e7ed">
        <b>{{ route.meta.title }}</b>
        <!-- 页面可通过 <Teleport to="#header-actions"> 把操作按钮放到标题栏右侧 -->
        <div id="header-actions" style="margin-left: auto; display: flex; align-items: center; gap: 8px" />
      </el-header>
      <el-main>
        <el-result v-if="failed" icon="error" title="无法连接本地服务" :sub-title="failMessage">
          <template #extra>
            <el-button type="primary" @click="boot">重试</el-button>
            <el-button v-if="logPath" @click="openLog">打开日志位置</el-button>
            <div v-if="logPath" class="log-path">日志文件：{{ logPath }}</div>
          </template>
        </el-result>
        <div v-else-if="!ready" v-loading="true" style="height: 300px" element-loading-text="正在启动本地服务..." />
        <!--
          「正在结算中」与「存档」是两条路由但共用同一个页面组件（批次 / 合同 / 项目），甘肃电信与安徽铁通又共用同一组路由。
          Vue Router 对同一组件会复用实例，只触发路由变化而不重新 onMounted，导致切换后还显示上一页的数据。
          用「路由名 + 区域标识」作 key，切换路由或区域就重建组件、重新加载；
          同一路由下改参数（如换批次）仍由各页面自己的 watch 处理，不会整页重建。
        -->
        <router-view v-else v-slot="{ Component, route: r }">
          <component :is="Component" :key="`${String(r.name)}:${String(r.params.areaKey ?? '')}`" />
        </router-view>
      </el-main>
    </el-container>
  </el-container>
</template>
