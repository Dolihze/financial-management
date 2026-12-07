<script setup lang="ts">
import { PROJECT_AREAS, type Permission } from '@fm/shared';
import { ElMessage } from 'element-plus';
import { passwordProblem, userNameProblem } from '@fm/shared';
import { errorMessage } from '@/utils/format';
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api, isTauri, resolveBackendBase, saveServerUrl, setBaseUrl } from '@/api';
import { setVersionConflictHandler } from '@/api/http';
import { useAuthStore } from '@/stores/auth';
import { useBaseStore } from '@/stores/base';
import { areaKeyOf, areaOfKey, projectMenuIndex, PROJECT_MENU_ROUTE, type ProjectMenuKind } from '@/utils/projectRoutes';

const route = useRoute();
const router = useRouter();
const base = useBaseStore();
const auth = useAuthStore();

/** 登录页是全屏独立页面：不显示侧边栏和标题栏 */
const onLoginPage = computed(() => route.name === 'login');

const ready = ref(false);
const failed = ref(false);
const failMessage = ref('无法连接到服务器');
/** 桌面端：可在失败页直接修改服务器地址（Web 同源部署没有这个概念） */
const canEditServer = isTauri();
const serverInput = ref('');
/** 桌面端尚未配置服务器地址（安装包没有内置默认地址，且用户还没填过） */
const needServer = ref(false);

/** 失败页保存服务器地址后重新连接；空串 = 清除自定义地址，恢复默认 */
async function applyServer() {
  try {
    saveServerUrl(serverInput.value);
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e));
    return;
  }
  await boot();
}

/**
 * 启动流程：
 * 1. 解析服务器地址（桌面端：用户保存 > 构建时默认；Web：同源）；桌面端没有任何地址就停在「请填写服务器地址」
 * 2. 用 /api/health 确认服务器可用（网络抖动短重试几次）
 * 3. 用 refresh token 恢复登录
 */
async function boot() {
  failed.value = false;
  needServer.value = false;
  ready.value = false;
  try {
    const url = resolveBackendBase();
    if (url === null) {
      needServer.value = true;
      throw new Error('请先填写服务器地址（由管理员提供，例如 https://fm.example.com）');
    }
    setBaseUrl(url);
    for (let i = 0; ; i++) {
      try {
        if ((await api.health()).ok) break;
      } catch (e) {
        if (i >= 5) throw e;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    // 先尝试用 refresh token（Web 的 HttpOnly Cookie / 桌面端的本机存储）恢复登录；没有就停在登录页
    await auth.restore();
    if (auth.isLoggedIn) await base.loadAll();
    // 路由守卫（router.ts）会等 auth.restore 完成后才首次判定：未登录直接落在 /login（不带多余的 redirect 闪跳），
    // 已登录直接进目标页。baseline：之前是先进入首页再弹到登录页。
    await router.isReady();
    // 重试（失败后再次 boot）时守卫已放行过，这里按最新登录状态重新判定当前页
    if (!auth.isLoggedIn && route.name !== 'login' && !route.meta.public) await router.replace(route.fullPath);
    ready.value = true;
  } catch (e) {
    auth.skipRestore();
    failMessage.value = e instanceof Error ? e.message : String(e);
    failed.value = true;
  }
}

onMounted(boot);

// 使用中会话失效（刷新 token 也失败，如被管理员停用 / 改密 / 被挤下线）：回到登录页并提示
watch(
  () => auth.expired,
  (v) => {
    if (!v) return;
    base.accounts = [];
    ElMessage.warning('登录已失效，请重新登录');
    void router.replace({ name: 'login', query: { redirect: route.fullPath } });
  }
);

// 乐观锁冲突（别人改过了）：刷新缓存的基础数据，避免下次编辑还用旧 version；具体提示由发起操作的页面显示
setVersionConflictHandler(() => {
  if (auth.isLoggedIn) void base.loadAll().catch(() => undefined);
});

/** 修改自己的用户名（displayName）：字符规则与后端一致；账号不可改 */
const nameDlg = reactive({ visible: false, saving: false, value: '' });
const nameProblem = computed(() => (nameDlg.value.trim() ? (userNameProblem(nameDlg.value.trim(), '用户名') ?? '') : ''));
const nameCanSave = computed(
  () => !!nameDlg.value.trim() && !nameProblem.value && nameDlg.value.trim() !== (auth.user?.displayName ?? '')
);
function openRename() {
  Object.assign(nameDlg, { visible: true, value: auth.user?.displayName ?? '' });
}
async function saveName() {
  if (!nameCanSave.value || nameDlg.saving) return;
  nameDlg.saving = true;
  try {
    await auth.updateDisplayName(nameDlg.value.trim());
    ElMessage.success('用户名已修改');
    nameDlg.visible = false;
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    nameDlg.saving = false;
  }
}

/** 修改自己的密码（需要原密码；成功后其他设备上的登录会被踢下线，当前登录保留） */
const pwd = reactive({ visible: false, saving: false, oldPassword: '', newPassword: '', confirm: '' });
/** 新密码自身的强度问题（显示在「新密码」下方） */
const pwdProblem = computed(() => (pwd.newPassword ? (passwordProblem(pwd.newPassword) ?? '') : ''));
/** 两次输入不一致（显示在「确认新密码」下方；确认框还没填时不提示） */
const pwdConfirmProblem = computed(() => (pwd.confirm && pwd.newPassword !== pwd.confirm ? '两次输入的新密码不一致' : ''));
const pwdCanSave = computed(
  () => !!pwd.oldPassword && !!pwd.newPassword && pwd.newPassword === pwd.confirm && !pwdProblem.value && !pwdConfirmProblem.value
);
async function savePassword() {
  if (!pwdCanSave.value || pwd.saving) return;
  pwd.saving = true;
  try {
    await api.auth.changePassword(pwd.oldPassword, pwd.newPassword);
    ElMessage.success('密码已修改');
    Object.assign(pwd, { visible: false, oldPassword: '', newPassword: '', confirm: '' });
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    pwd.saving = false;
  }
}

async function onLogout() {
  await auth.logout();
  base.accounts = [];
  base.categories = [];
  base.counterparties = [];
  await router.replace({ name: 'login' });
}

interface MenuLeaf {
  path: string;
  title: string;
  /** 需要的权限点；缺省 = 所有登录用户可见 */
  permission?: Permission;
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
      { path: '/settings/regions', title: '区域管理' },
      // 以下两项仅管理员可见（见 visibleMenus）
      { path: '/settings/users', title: '用户管理', permission: 'user:manage' },
      { path: '/settings/audit', title: '操作日志', permission: 'user:manage' },
      { path: '/settings/backup', title: '数据库备份', permission: 'user:manage' }
    ]
  }
];

/** 按权限过滤菜单：没有权限的菜单项不显示（后端仍会校验，这里只是不展示） */
const visibleMenus = computed(() =>
  menus.map((m) => (m.children ? { ...m, children: m.children.filter((c) => !c.permission || auth.can(c.permission)) } : m))
);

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
  <router-view v-if="onLoginPage && ready" />
  <el-container v-else style="height: 100%">
    <el-aside width="220px" class="app-aside">
      <div class="app-brand">财务及项目管理</div>
      <el-menu
        :default-active="activeMenu"
        :default-openeds="openeds"
        class="app-menu"
        background-color="transparent"
        text-color="#a9c4ec"
        active-text-color="#e4f1ff"
        @select="onMenuSelect"
      >
        <template v-for="m in visibleMenus" :key="m.path">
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
      <el-header class="app-header">
        <b class="app-header-title">{{ route.meta.title }}</b>
        <!-- 页面可通过 <Teleport to="#header-actions"> 把操作按钮放到标题栏右侧 -->
        <div id="header-actions" style="margin-left: auto; display: flex; align-items: center; gap: 8px" />
        <!-- 当前用户：只显示名称（不向用户暴露角色），下拉里退出登录 -->
        <el-dropdown v-if="auth.user" :tabindex="-1" style="margin-left: 16px; margin-right: 12px" @command="(c: string) => c === 'logout' && onLogout()">
          <span class="user-chip">
            <el-icon><User /></el-icon>
            {{ auth.user.displayName || auth.user.username }}
          </span>
          <template #dropdown>
            <el-dropdown-menu>
              <el-dropdown-item command="rename" @click="openRename">修改用户名</el-dropdown-item>
              <el-dropdown-item command="password" @click="pwd.visible = true">修改密码</el-dropdown-item>
              <el-dropdown-item command="logout" divided>退出登录</el-dropdown-item>
            </el-dropdown-menu>
          </template>
        </el-dropdown>
      </el-header>
      <el-main>
        <el-result v-if="failed" icon="error" :title="needServer ? '尚未配置服务器' : '无法连接服务器'" :sub-title="failMessage">
          <template #extra>
            <div v-if="canEditServer" class="server-edit">
              <el-input v-model="serverInput" placeholder="服务器地址，例如 https://fm.example.com" clearable @keyup.enter="applyServer" />
              <el-button type="primary" @click="applyServer">保存并连接</el-button>
            </div>
            <el-button v-if="!needServer" @click="boot">重试</el-button>
          </template>
        </el-result>
        <div v-else-if="!ready" v-loading="true" style="height: 300px" element-loading-text="正在连接服务器..." />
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

  <el-dialog v-model="nameDlg.visible" title="修改用户名" width="440px" draggable :close-on-click-modal="false">
    <el-form label-width="90px" @submit.prevent="saveName">
      <el-form-item label="账号"><el-input :model-value="auth.user?.username ?? ''" disabled /></el-form-item>
      <el-form-item label="用户名" :error="nameProblem"><el-input v-model="nameDlg.value" maxlength="50" @keyup.enter="saveName" /></el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="nameDlg.visible = false">取消</el-button>
      <el-button type="primary" :disabled="!nameCanSave" :loading="nameDlg.saving" @click="saveName">保存</el-button>
    </template>
  </el-dialog>

  <el-dialog v-model="pwd.visible" title="修改密码" width="480px" draggable :close-on-click-modal="false">
    <el-form label-width="130px" @submit.prevent="savePassword">
      <el-form-item label="原密码"><el-input v-model="pwd.oldPassword" type="password" show-password autocomplete="current-password" /></el-form-item>
      <el-form-item label="新密码" :error="pwdProblem"><el-input v-model="pwd.newPassword" type="password" show-password autocomplete="new-password" placeholder="至少 8 位，含字母和数字" /></el-form-item>
      <el-form-item label="确认新密码" :error="pwdConfirmProblem"><el-input v-model="pwd.confirm" type="password" show-password autocomplete="new-password" @keyup.enter="savePassword" /></el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="pwd.visible = false">取消</el-button>
      <el-button type="primary" :disabled="!pwdCanSave" :loading="pwd.saving" @click="savePassword">保存</el-button>
    </template>
  </el-dialog>
</template>
