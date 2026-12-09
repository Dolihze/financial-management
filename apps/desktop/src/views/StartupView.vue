<script setup lang="ts">
/**
 * 启动页：全屏独立页面（不含侧边栏 / 标题栏），在还不知道是否已登录时显示，避免暴露菜单。
 * 两种状态：连接中（旋转图标）/ 连接失败（错误信息 + 重试）。底色与登录页、桌面窗口底色（#1f2d3d）一致，过渡时不闪。
 */
defineProps<{
  failed: boolean;
  message?: string;
}>();
defineEmits<{ (e: 'retry'): void }>();
</script>

<template>
  <div class="startup-wrap">
    <div class="startup-box">
      <div class="brand">
        <span class="logo"><el-icon><Wallet /></el-icon></span>
        <span class="logo-text">财务及项目管理</span>
      </div>
      <template v-if="failed">
        <el-icon class="state-icon error"><CircleCloseFilled /></el-icon>
        <div class="state-title">无法连接服务器</div>
        <div class="state-sub">{{ message }}</div>
        <el-button type="primary" size="large" class="retry-btn" @click="$emit('retry')">重 试</el-button>
      </template>
      <template v-else>
        <el-icon class="state-icon is-loading"><Loading /></el-icon>
        <div class="state-title">正在连接服务器...</div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.startup-wrap {
  height: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  box-sizing: border-box;
  background: radial-gradient(circle at 20% 20%, #2c4259 0%, #1f2d3d 45%, #141e29 100%);
}
.startup-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  max-width: 480px;
  text-align: center;
  color: #e4f1ff;
}
.brand {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 40px;
}
.logo {
  width: 40px;
  height: 40px;
  border-radius: 10px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 22px;
  color: #fff;
  background: linear-gradient(135deg, #4aa3ff, #2f6fb8);
}
.logo-text {
  font-size: 22px;
  font-weight: 700;
  letter-spacing: 1px;
}
.state-icon {
  font-size: 48px;
  color: #4aa3ff;
}
.state-icon.error {
  color: #f56c6c;
}
.state-title {
  margin-top: 16px;
  font-size: 16px;
  color: #cfe0f7;
}
.state-sub {
  margin-top: 8px;
  font-size: 13px;
  color: #8ea6c4;
  word-break: break-all;
}
.retry-btn {
  margin-top: 24px;
  min-width: 120px;
}
</style>
