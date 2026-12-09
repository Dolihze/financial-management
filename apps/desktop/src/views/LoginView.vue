<script setup lang="ts">
import { Close, Lock, User } from '@element-plus/icons-vue';
import { ElMessage } from 'element-plus';
import { onMounted, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';

import { credentialsSupported, listSavedAccounts, removeSavedAccount, saveAccount, type SavedAccount } from '@/api/credentials';
import { useAuthStore } from '@/stores/auth';
import { useBaseStore } from '@/stores/base';
import { errorMessage } from '@/utils/format';

const auth = useAuthStore();
const base = useBaseStore();
const route = useRoute();
const router = useRouter();

const username = ref('');
const password = ref('');
const loading = ref(false);
const error = ref('');

/**
 * 「记住账号」：仅桌面端提供。密码由桌面壳用 Windows DPAPI 加密存在本机，不经过后端、不入库
 * （见 src-tauri/src/credentials.rs）。Web 端 supported 为 false，下面的界面都不显示。
 */
const supported = credentialsSupported();
const rememberAccount = ref(true);
/** 已保存的账号（最近登录的在前） */
const savedAccounts = ref<SavedAccount[]>([]);

onMounted(async () => {
  if (!supported) return;
  savedAccounts.value = await listSavedAccounts();
  // 默认填上最近登录的账号和密码，与常见「记住密码」体验一致
  const last = savedAccounts.value[0];
  if (last) fill(last);
});

function fill(account: SavedAccount) {
  username.value = account.username;
  password.value = account.password;
}

/**
 * 账号输入框的候选：聚焦时给全部已保存账号（输入框里已有最近账号，按它过滤就只剩自己一项，等于没弹）；
 * 用户手动输入后按内容过滤，没有匹配就不弹窗，方便输入新账号。
 */
let justFocused = false;
const onAccountFocus = () => {
  justFocused = true;
};
const onAccountInput = () => {
  justFocused = false;
};
function queryAccounts(text: string, cb: (list: SavedAccount[]) => void) {
  if (justFocused) {
    justFocused = false;
    cb(savedAccounts.value);
    return;
  }
  const kw = (text || '').trim();
  cb(kw ? savedAccounts.value.filter((a) => a.username.includes(kw)) : savedAccounts.value);
}

/** 选中候选账号：密码自动填入 */
function onSelectAccount(item: Record<string, unknown>) {
  fill(item as unknown as SavedAccount);
}

/** 删除某个已保存账号（× 按钮）；删的正是当前输入的账号时同时清空密码 */
async function removeAccount(account: SavedAccount) {
  if (!(await removeSavedAccount(account.username))) {
    ElMessage.error('删除失败，请稍后重试');
    return;
  }
  savedAccounts.value = savedAccounts.value.filter((a) => a.username !== account.username);
  if (username.value === account.username) password.value = '';
  ElMessage.success('已删除保存的账号');
}

/** 登录成功后：勾选 -> 保存 / 更新该账号；未勾选 -> 只清除该账号的记录（其它账号保留） */
async function persistAccount(name: string, pwd: string) {
  if (!supported) return;
  if (rememberAccount.value) {
    const r = await saveAccount(name, pwd);
    if (r === 'username-only') ElMessage.warning('已记住账号，但当前系统不支持安全保存密码，下次需重新输入密码');
  } else if (savedAccounts.value.some((a) => a.username === name)) {
    await removeSavedAccount(name);
  }
}

async function submit() {
  if (!username.value.trim() || !password.value) {
    error.value = '请输入账号/用户名和密码';
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    await auth.login(username.value.trim(), password.value);
    // 只在登录成功后才保存，避免存下输错的密码；保存失败不影响登录
    await persistAccount(username.value.trim(), password.value);
    await base.loadAll();
    password.value = '';
    const redirect = typeof route.query.redirect === 'string' && route.query.redirect.startsWith('/') ? route.query.redirect : '/';
    await router.replace(redirect);
  } catch (e) {
    // 后端对「账号不存在」与「密码错误」返回同样的提示，这里原样展示
    error.value = errorMessage(e);
    ElMessage.closeAll();
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="login-wrap">
    <div class="ring ring-a"></div>
    <div class="ring ring-b"></div>
    <div class="ring ring-c"></div>
    <div class="glow"></div>
    <div class="login-panel">
      <section class="form-side">
        <div class="form-box">
          <div class="brand">
            <span class="logo"><el-icon><Wallet /></el-icon></span>
            <span class="logo-text">财务及项目管理</span>
          </div>
          <el-form class="login-form" @submit.prevent="submit">
            <el-form-item>
              <!-- 桌面端：账号框带「已保存账号」下拉，选中后密码自动填入 -->
              <el-autocomplete
                v-if="supported"
                v-model="username"
                :fetch-suggestions="queryAccounts"
                :trigger-on-focus="true"
                :debounce="0"
                :fit-input-width="true"
                value-key="username"
                placeholder="账号/用户名"
                size="large"
                autocomplete="off"
                :prefix-icon="User"
                popper-class="account-select-popper"
                class="account-autocomplete"
                @focus="onAccountFocus"
                @input="onAccountInput"
                @select="onSelectAccount"
                @keyup.enter="submit"
              >
                <template #default="{ item }">
                  <div class="account-option">
                    <span class="account-name">{{ item.username }}</span>
                    <el-icon
                      class="account-remove"
                      title="删除该账号保存的密码"
                      @click.stop.prevent="removeAccount(item)"
                      @mousedown.stop.prevent
                    >
                      <Close />
                    </el-icon>
                  </div>
                </template>
              </el-autocomplete>
              <el-input
                v-else
                v-model="username"
                placeholder="账号/用户名"
                size="large"
                autocomplete="username"
                autofocus
                :prefix-icon="User"
                @keyup.enter="submit"
              />
            </el-form-item>
            <el-form-item>
              <el-input
                v-model="password"
                type="password"
                placeholder="密码"
                size="large"
                show-password
                autocomplete="current-password"
                :prefix-icon="Lock"
                @keyup.enter="submit"
              />
            </el-form-item>
            <div v-if="supported" class="remember-row">
              <el-checkbox v-model="rememberAccount">记住账号密码</el-checkbox>
            </div>
            <el-alert v-if="error" :title="error" type="error" show-icon :closable="false" class="login-error" />
            <el-button type="primary" size="large" class="login-btn" :loading="loading" @click="submit">登 录</el-button>
          </el-form>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.login-wrap {
  position: relative;
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  box-sizing: border-box;
  overflow: hidden;
  background: radial-gradient(circle at 20% 20%, #2c4259 0%, #1f2d3d 45%, #141e29 100%);
}

/* ---------- 背景装饰：以卡片为中心的同心圆与光晕 ---------- */
.ring {
  position: absolute;
  left: 50%;
  top: 50%;
  border-radius: 50%;
  border: 1px solid rgba(255, 255, 255, 0.08);
  transform: translate(-50%, -50%);
  pointer-events: none;
}
.ring-a {
  width: 620px;
  height: 620px;
}
.ring-b {
  width: 900px;
  height: 900px;
  border-color: rgba(255, 255, 255, 0.055);
}
.ring-c {
  width: 1200px;
  height: 1200px;
  border-color: rgba(255, 255, 255, 0.035);
}
.glow {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 760px;
  height: 760px;
  transform: translate(-50%, -50%);
  background: radial-gradient(circle, rgba(64, 158, 255, 0.28) 0%, rgba(64, 158, 255, 0) 68%);
  pointer-events: none;
}

/* ---------- 登录卡片 ---------- */
.login-panel {
  position: relative;
  z-index: 1;
  width: 460px;
  max-width: 100%;
  border-radius: 16px;
  background: #fff;
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.45);
}
.form-side {
  padding: 44px 52px 40px;
}
.form-box {
  width: 100%;
}

/* 顶部：logo + 系统名称 */
.brand {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 16px;
  margin-bottom: 36px;
}
.logo {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 72px;
  height: 72px;
  border-radius: 20px;
  font-size: 40px;
  color: #fff;
  background: linear-gradient(135deg, #4aa3ff, #2f6fb8);
  box-shadow: 0 12px 26px rgba(64, 158, 255, 0.4), inset 0 1px 0 rgba(255, 255, 255, 0.35);
}
.logo-text {
  font-size: 28px;
  font-weight: 700;
  letter-spacing: 3px;
  color: #1f2d3d;
  white-space: nowrap;
}

/* 表单 */
.login-form :deep(.el-input__wrapper) {
  padding: 4px 14px;
  border-radius: 8px;
  background: #f5f7fa;
  box-shadow: 0 0 0 1px #e4e7ed inset;
  transition: box-shadow 0.2s, background 0.2s;
}
.login-form :deep(.el-input__wrapper:hover) {
  box-shadow: 0 0 0 1px #c0c4cc inset;
}
.login-form :deep(.el-input__wrapper.is-focus) {
  background: #fff;
  box-shadow: 0 0 0 1px #409eff inset, 0 0 0 4px rgba(64, 158, 255, 0.15);
}
.login-form :deep(.el-input__prefix) {
  color: #909399;
}
.login-form :deep(.el-form-item) {
  margin-bottom: 22px;
}
.login-error {
  margin-bottom: 18px;
}
.account-autocomplete {
  width: 100%;
}
.remember-row {
  margin: -8px 0 14px;
}

.login-btn {
  width: 100%;
  height: 48px;
  border-radius: 8px;
  font-size: 20px;
  letter-spacing: 6px;
  box-shadow: 0 8px 18px rgba(64, 158, 255, 0.35);
}


/* ---------- 窄窗口 ---------- */
@media (max-width: 520px) {
  .form-side {
    padding: 36px 28px 32px;
  }
}
</style>

<!-- 下拉弹层挂在 body 下，scoped 样式够不到，这里用全局样式（限定在 popper-class 内） -->
<style>
.account-select-popper .account-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.account-select-popper .account-name {
  overflow: hidden;
  text-overflow: ellipsis;
}
.account-select-popper .account-remove {
  flex: none;
  margin-left: 8px;
  color: #909399;
  cursor: pointer;
}
.account-select-popper .account-remove:hover {
  color: #f56c6c;
}
</style>
