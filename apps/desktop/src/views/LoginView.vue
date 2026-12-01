<script setup lang="ts">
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
    error.value = '请输入用户名和密码';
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
    // 后端对「用户名不存在」与「密码错误」返回同样的提示，这里原样展示
    error.value = errorMessage(e);
    ElMessage.closeAll();
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="login-wrap">
    <el-card class="login-card" shadow="always">
      <div class="title">财务及项目管理</div>
      <div class="subtitle">请登录</div>
      <el-form @submit.prevent="submit">
        <el-form-item>
          <el-input v-model="username" placeholder="用户名" size="large" autocomplete="username" autofocus @keyup.enter="submit" />
        </el-form-item>
        <el-form-item>
          <el-input
            v-model="password"
            type="password"
            placeholder="密码"
            size="large"
            show-password
            autocomplete="current-password"
            @keyup.enter="submit"
          />
        </el-form-item>
        <el-alert v-if="error" :title="error" type="error" show-icon :closable="false" style="margin-bottom: 12px" />
        <el-button type="primary" size="large" style="width: 100%" :loading="loading" @click="submit">登录</el-button>
      </el-form>
      <div v-if="canEditServer" class="server-box">
        <el-link type="info" :underline="false" @click="showServer = !showServer">服务器：{{ currentServer || "（未配置）" }}</el-link>
        <div v-if="showServer" class="server-edit-row">
          <el-input v-model="serverInput" placeholder="https://fm.example.com（留空 = 恢复默认）" clearable @keyup.enter="applyServer" />
          <el-button @click="applyServer">保存</el-button>
        </div>
      </div>
    </el-card>
  </div>
</template>

<style scoped>
.login-wrap {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #1f2d3d;
}
.login-card {
  width: 360px;
}
.title {
  font-size: 22px;
  font-weight: 600;
  text-align: center;
  color: #1f2d3d;
}
.subtitle {
  text-align: center;
  color: #909399;
  margin: 6px 0 22px;
}
.server-box {
  margin-top: 16px;
  text-align: center;
  font-size: 12px;
}
.server-edit-row {
  display: flex;
  gap: 8px;
  margin-top: 8px;
}
</style>
