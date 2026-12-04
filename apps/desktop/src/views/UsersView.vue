<script setup lang="ts">
/**
 * 设置 → 用户管理（仅管理员）：新增用户、改用户名 / 角色、停用 / 启用、重置密码。
 * 界面称呼：username =「账号」（不可改），displayName =「用户名」；两者都唯一，登录时任一都可用。
 * 乐观锁：编辑、重置密码都带打开时拿到的 version；别人先改过则提示并刷新。
 * 停用 / 改角色 / 重置密码都会让该用户当前的登录立即失效。
 */
import { passwordProblem, userNameProblem, USER_ROLES, USER_ROLE_LABELS, type UserAccount, type UserRole } from '@fm/shared';
import { ElMessage, ElMessageBox } from 'element-plus';
import { computed, onMounted, reactive, ref } from 'vue';
import { api, isVersionConflict } from '@/api';
import { useAuthStore } from '@/stores/auth';
import { errorMessage } from '@/utils/format';

const auth = useAuthStore();
const rows = ref<UserAccount[]>([]);
const loading = ref(false);

async function load() {
  loading.value = true;
  try {
    rows.value = await api.users.list();
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    loading.value = false;
  }
}
onMounted(load);

/** 保存失败的统一处理：版本冲突时提示并刷新列表，让用户基于最新数据重新操作 */
async function onSaveError(e: unknown) {
  ElMessage.error(errorMessage(e));
  if (isVersionConflict(e)) {
    await load();
    dlg.visible = false;
    pw.visible = false;
  }
}

// ---------- 新增 / 编辑 ----------
const dlg = reactive({
  visible: false,
  saving: false,
  target: null as UserAccount | null,
  username: '',
  displayName: '',
  role: 'user' as UserRole,
  password: ''
});
const createProblem = computed(() => (dlg.target || !dlg.password ? '' : (passwordProblem(dlg.password) ?? '')));
// 账号 / 用户名的字符规则与后端一致（@fm/shared 的 userNameProblem）；输入过内容后才提示，空着时不打扰
const usernameProblem = computed(() => (dlg.target || !dlg.username.trim() ? '' : (userNameProblem(dlg.username.trim(), '账号', 2) ?? '')));
const displayNameProblem = computed(() => {
  const v = dlg.displayName.trim();
  // 新增时留空 = 默认等于账号；编辑时不能清空
  if (!v) return '';
  return userNameProblem(v, '用户名') ?? '';
});
const canSave = computed(() =>
  dlg.target
    ? !!dlg.displayName.trim() && !displayNameProblem.value
    : !userNameProblem(dlg.username.trim(), '账号', 2) && !displayNameProblem.value && !!dlg.password && !createProblem.value
);

function openCreate() {
  Object.assign(dlg, { visible: true, target: null, username: '', displayName: '', role: 'user', password: '' });
}
function openEdit(u: UserAccount) {
  Object.assign(dlg, { visible: true, target: u, username: u.username, displayName: u.displayName, role: u.role, password: '' });
}

async function save() {
  if (!canSave.value || dlg.saving) return;
  dlg.saving = true;
  try {
    if (dlg.target) {
      const roleChanged = dlg.role !== dlg.target.role;
      if (roleChanged) {
        await ElMessageBox.confirm('修改角色后，该用户当前的登录会立即失效，需要重新登录。确定修改吗？', '修改角色', { type: 'warning' });
      }
      await api.users.update(dlg.target.id, { version: dlg.target.version, displayName: dlg.displayName.trim(), role: dlg.role });
      ElMessage.success('已保存');
    } else {
      await api.users.create({ username: dlg.username.trim(), displayName: dlg.displayName.trim(), role: dlg.role, password: dlg.password });
      ElMessage.success('已新增用户');
    }
    dlg.visible = false;
    await load();
  } catch (e) {
    if (e !== 'cancel') await onSaveError(e);
  } finally {
    dlg.saving = false;
  }
}

async function toggleActive(u: UserAccount) {
  const to = !u.active;
  try {
    await ElMessageBox.confirm(
      to ? `启用用户「${u.username}」？` : `停用用户「${u.username}」？停用后该用户会立即下线，且无法再登录。`,
      to ? '启用用户' : '停用用户',
      { type: 'warning', confirmButtonText: to ? '启用' : '停用' }
    );
  } catch {
    return;
  }
  try {
    await api.users.update(u.id, { version: u.version, active: to });
    ElMessage.success(to ? '已启用' : '已停用');
    await load();
    // 不小心停用了自己：后端会让当前会话失效，下一次请求自然回到登录页
  } catch (e) {
    await onSaveError(e);
  }
}

/** 手动解锁被连续输错密码锁住的账号（不改密码、不影响其他登录） */
async function unlock(u: UserAccount) {
  try {
    await api.users.unlock(u.id);
    ElMessage.success(`已解锁「${u.username}」`);
    await load();
  } catch (e) {
    ElMessage.error(errorMessage(e));
  }
}

// ---------- 重置密码 ----------
const pw = reactive({ visible: false, saving: false, target: null as UserAccount | null, password: '' });
const pwProblem = computed(() => (pw.password ? (passwordProblem(pw.password) ?? '') : ''));
function openReset(u: UserAccount) {
  Object.assign(pw, { visible: true, target: u, password: '' });
}
async function resetPassword() {
  if (!pw.target || !pw.password || pwProblem.value || pw.saving) return;
  pw.saving = true;
  try {
    await api.users.resetPassword(pw.target.id, pw.target.version, pw.password);
    ElMessage.success('密码已重置，该用户的登录已失效');
    pw.visible = false;
    await load();
  } catch (e) {
    await onSaveError(e);
  } finally {
    pw.saving = false;
  }
}
</script>

<template>
  <div v-loading="loading" class="fill-page">
    <div style="margin-bottom: 12px">
      <el-button type="primary" icon="Plus" @click="openCreate">新增用户</el-button>
    </div>
    <div class="fill-table">
    <el-table :data="rows" border height="100%">
      <el-table-column label="账号" prop="username" min-width="120" />
      <el-table-column label="用户名" prop="displayName" min-width="120" />
      <el-table-column label="角色" width="200">
        <template #default="{ row }">
          <el-tag :type="row.role === 'admin' ? 'danger' : 'info'">{{ USER_ROLE_LABELS[row.role as UserRole] }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="状态" width="200">
        <template #default="{ row }">
          <el-tag v-if="row.locked" type="warning">已锁定</el-tag>
          <el-tag v-else :type="row.active ? 'success' : 'info'">{{ row.active ? '正常' : '已停用' }}</el-tag>
        </template>
      </el-table-column>
      <el-table-column label="在线设备数" prop="sessionCount" width="150" />
      <el-table-column label="创建时间" width="290">
        <template #default="{ row }">{{ row.createdAt.slice(0, 16).replace('T', ' ') }}</template>
      </el-table-column>
      <el-table-column label="操作" width="250">
        <template #default="{ row }">
          <el-button link type="primary" @click="openEdit(row)">编辑</el-button>
          <el-button link type="primary" @click="openReset(row)">重置密码</el-button>
          <el-button v-if="row.locked" link type="warning" @click="unlock(row)">解锁</el-button>
          <el-button link :type="row.active ? 'danger' : 'success'" :disabled="row.id === auth.user?.id && row.active" @click="toggleActive(row)">
            {{ row.active ? '停用' : '启用' }}
          </el-button>
        </template>
      </el-table-column>
    </el-table>
    </div>

    <el-dialog v-model="dlg.visible" :title="dlg.target ? '编辑用户' : '新增用户'" width="440px" draggable :close-on-click-modal="false">
      <el-form label-width="110px" @submit.prevent="save">
        <el-form-item label="账号" :error="usernameProblem"><el-input v-model="dlg.username" :disabled="!!dlg.target" maxlength="50" /></el-form-item>
        <el-form-item label="用户名" :error="displayNameProblem"><el-input v-model="dlg.displayName" maxlength="50" /></el-form-item>
        <el-form-item label="角色">
          <el-select v-model="dlg.role" style="width: 100%">
            <el-option v-for="r in USER_ROLES" :key="r" :label="USER_ROLE_LABELS[r]" :value="r" />
          </el-select>
        </el-form-item>
        <template v-if="!dlg.target">
          <el-form-item label="初始密码" :error="createProblem"><el-input v-model="dlg.password" type="password" show-password autocomplete="new-password" placeholder="至少 8 位，含字母和数字" /></el-form-item>
        </template>
      </el-form>
      <template #footer>
        <el-button @click="dlg.visible = false">取消</el-button>
        <el-button type="primary" :disabled="!canSave" :loading="dlg.saving" @click="save">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="pw.visible" width="440px" draggable :close-on-click-modal="false">
      <template #header>
        <div class="reset-pw-title">
          <span class="el-dialog__title">重置密码</span>
          <el-tooltip content="重置后该用户所有设备上的登录立即失效，需用新密码重新登录。" placement="bottom-start" :show-after="100">
            <el-icon class="reset-pw-hint"><QuestionFilled /></el-icon>
          </el-tooltip>
        </div>
      </template>
      <el-form label-width="90px" @submit.prevent="resetPassword">
        <el-form-item label="账号">
          <el-input :model-value="pw.target?.username ?? ''" disabled />
        </el-form-item>
        <el-form-item label="新密码" :error="pwProblem">
          <el-input v-model="pw.password" type="password" show-password autocomplete="new-password" placeholder="至少 8 位，含字母和数字" @keyup.enter="resetPassword" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="pw.visible = false">取消</el-button>
        <el-button type="primary" :disabled="!pw.password || !!pwProblem" :loading="pw.saving" @click="resetPassword">重置</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
/* 重置密码弹窗标题行：标题文字与问号图标在垂直方向居中对齐 */
.reset-pw-title {
  display: flex;
  align-items: center;
  gap: 8px;
}
.reset-pw-title .el-dialog__title {
  line-height: 1;
}
/* 标题旁的问号提示图标 */
.reset-pw-hint {
  font-size: 18px;
  color: #909399;
  cursor: help;
  outline: none;
}
.reset-pw-hint:hover {
  color: var(--el-color-primary);
}
</style>
