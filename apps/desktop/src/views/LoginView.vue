<script setup lang="ts">
import { Lock, User } from '@element-plus/icons-vue';
import { ElMessage } from 'element-plus';
import { ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { getBaseUrl, setBaseUrl } from '@/api/http';
import { getSavedServerUrl, isTauri, resolveBackendBase, saveServerUrl } from '@/api/backend';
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

/** 桌面端可在登录页切换服务器（测试 / 正式环境）；Web 与服务器同源，不需要 */
const canEditServer = isTauri();
const showServer = ref(false);
const serverInput = ref(getSavedServerUrl() ?? '');
const currentServer = ref(getBaseUrl());

function applyServer() {
  try {
    saveServerUrl(serverInput.value);
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
    return;
  }
  const url = resolveBackendBase();
  if (url === null) {
    error.value = '请填写服务器地址';
    return;
  }
  setBaseUrl(url);
  currentServer.value = getBaseUrl();
  error.value = '';
  ElMessage.success(`已切换服务器：${currentServer.value}`);
  showServer.value = false;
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
              <el-input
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
            <el-alert v-if="error" :title="error" type="error" show-icon :closable="false" class="login-error" />
            <el-button type="primary" size="large" class="login-btn" :loading="loading" @click="submit">登 录</el-button>
          </el-form>
          <div v-if="canEditServer" class="server-box">
            <el-link type="info" :underline="false" @click="showServer = !showServer">
              <el-icon><Connection /></el-icon>
              <span class="server-text">服务器：{{ currentServer || '（未配置）' }}</span>
            </el-link>
            <div v-if="showServer" class="server-edit-row">
              <el-input v-model="serverInput" placeholder="https://fm.example.com（留空 = 恢复默认）" clearable @keyup.enter="applyServer" />
              <el-button @click="applyServer">保存</el-button>
            </div>
          </div>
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
.login-btn {
  width: 100%;
  height: 48px;
  border-radius: 8px;
  font-size: 20px;
  letter-spacing: 6px;
  box-shadow: 0 8px 18px rgba(64, 158, 255, 0.35);
}
.server-box {
  margin-top: 26px;
  padding-top: 18px;
  border-top: 1px dashed #e4e7ed;
  text-align: center;
  font-size: 16px;
}
.server-text {
  margin-left: 4px;
  word-break: break-all;
}
.server-edit-row {
  display: flex;
  gap: 8px;
  margin-top: 10px;
}

/* ---------- 窄窗口 ---------- */
@media (max-width: 520px) {
  .form-side {
    padding: 36px 28px 32px;
  }
}
</style>
