<script setup lang="ts">
import { ACCOUNT_TYPES, ACCOUNT_TYPE_LABELS, type Account, type AccountType, type ActiveAccountType } from '@fm/shared';
import { ElMessage, ElMessageBox } from 'element-plus';
import { computed, reactive, ref } from 'vue';
import { api } from '@/api';
import { useBaseStore } from '@/stores/base';
import { reportError, formatMoney, fromCents, toCents } from '@/utils/format';

const base = useBaseStore();
const dialog = ref(false);
const form = reactive({ type: 'bank' as ActiveAccountType, name: '', bankName: '', accountNo: '', opening: '0', note: '' });
const isBank = computed(() => form.type === 'bank');
const canSubmit = computed(
  () => !!form.name.trim() && (!isBank.value || (!!form.bankName.trim() && !!form.accountNo.trim()))
);

/** 正在编辑的账户 id；为空表示新增 */
const editingId = ref<string | null>(null);
const editingVersion = ref(0);

function openDialog() {
  editingId.value = null;
  editingVersion.value = 0;
  Object.assign(form, { type: 'bank', name: '', bankName: '', accountNo: '', opening: '0', note: '' });
  dialog.value = true;
}

function openEdit(row: Account) {
  editingId.value = row.id;
  editingVersion.value = row.version; // 乐观锁：保存时带上打开时的版本号
  Object.assign(form, {
    // 历史遗留类型（现金等）不在可选项内，编辑时按银行账户处理
    type: (ACCOUNT_TYPES as readonly string[]).includes(row.type) ? row.type : 'bank',
    name: row.name,
    bankName: row.bankName,
    accountNo: row.accountNo,
    opening: fromCents(row.openingBalance), // 仅展示：期初余额建账后不可修改
    note: row.note
  });
  dialog.value = true;
}

async function submit() {
  try {
    const body = {
      name: form.name,
      type: form.type,
      ...(isBank.value ? { bankName: form.bankName, accountNo: form.accountNo } : {}),
      note: form.note
    };
    if (editingId.value) {
      await api.accounts.update(editingId.value, { ...body, version: editingVersion.value }); // 期初余额不可修改，不提交
    } else {
      await api.accounts.create({ ...body, openingBalance: toCents(form.opening || '0') });
    }
    dialog.value = false;
    await base.loadAccounts();
    ElMessage.success(editingId.value ? '账户已保存' : '账户已创建');
  } catch (e) {
    await reportError(e, async () => { dialog.value = false; await base.loadAccounts(); });
  }
}

async function archive(id: string, name: string, version: number) {
  try {
    await ElMessageBox.confirm(`确认归档账户「${name}」？归档后不能再记账（仅余额为 0 的账户可归档）。`, '归档账户', { type: 'warning' });
    await api.accounts.archive(id, version);
    await base.loadAccounts();
    ElMessage.success('已归档');
  } catch (e) {
    if (e !== 'cancel') await reportError(e, () => base.loadAccounts());
  }
}
</script>

<template>
  <div class="fill-page">
    <div class="page-toolbar">
      <el-button type="primary" icon="Plus" @click="openDialog">新增账户</el-button>
      <span class="spacer" />
      <span>合计：<b>{{ formatMoney(base.totalBalance) }}</b></span>
    </div>

    <div class="fill-table">
    <el-table :data="base.accounts" border height="100%">
      <el-table-column prop="name" label="账户名称" width="190" />
      <el-table-column label="类型" width="110">
        <template #default="{ row }">{{ ACCOUNT_TYPE_LABELS[row.type as AccountType] }}</template>
      </el-table-column>
      <el-table-column prop="bankName" label="开户银行" width="230" />
      <el-table-column prop="accountNo" label="银行卡号" width="272" />
      <el-table-column label="期初余额" align="right" width="150">
        <template #default="{ row }">{{ formatMoney(row.openingBalance) }}</template>
      </el-table-column>
      <el-table-column label="未入账金额" align="right" width="150">
        <template #default="{ row }">{{ formatMoney(row.unpostedAmount) }}</template>
      </el-table-column>
      <el-table-column label="当前余额" align="right" width="170">
        <template #default="{ row }"><b>{{ formatMoney(row.balance) }}</b></template>
      </el-table-column>
      <el-table-column label="备注" min-width="200">
        <template #default="{ row }"><div class="note-cell">{{ row.note }}</div></template>
      </el-table-column>
      <el-table-column label="操作" width="130">
        <template #default="{ row }">
          <el-button link type="primary" @click="openEdit(row)">编辑</el-button>
          <el-button link type="danger" @click="archive(row.id, row.name, row.version)">归档</el-button>
        </template>
      </el-table-column>
    </el-table>
    </div>

    <el-dialog v-model="dialog" :title="editingId ? '编辑账户' : '新增账户'" width="500px" draggable destroy-on-close align-center>
      <el-form :model="form" label-width="120px">
        <el-form-item label="账户类型">
          <el-select v-model="form.type" style="width: 100%">
            <el-option v-for="t in ACCOUNT_TYPES" :key="t" :value="t" :label="ACCOUNT_TYPE_LABELS[t]" />
          </el-select>
        </el-form-item>
        <el-form-item label="账户名称"><el-input v-model="form.name" /></el-form-item>
        <template v-if="isBank">
          <el-form-item label="开户银行"><el-input v-model="form.bankName" /></el-form-item>
          <el-form-item label="银行卡号"><el-input v-model="form.accountNo" /></el-form-item>
        </template>
        <el-form-item label="期初余额">
          <el-input v-model="form.opening" :disabled="!!editingId" placeholder="元，如 10000.00" />
        </el-form-item>
        <el-form-item label="备注">
          <el-input v-model="form.note" type="textarea" :rows="3" maxlength="200" show-word-limit />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dialog = false">取消</el-button>
        <el-button type="primary" :disabled="!canSubmit" @click="submit">确定</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
/* 备注保留换行，最多展示 3 行，超出显示省略号 */
.note-cell {
  display: -webkit-box;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  line-clamp: 3;
  overflow: hidden;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
