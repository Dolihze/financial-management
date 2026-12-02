<script setup lang="ts">
/**
 * 设置 → 操作日志（仅管理员，只读）：谁在什么时候对什么数据做了什么。
 * 第二期之前的旧记录没有操作人（显示为「—」）。
 */
import { ElMessage } from 'element-plus';
import { onMounted, reactive, ref } from 'vue';
import { api, type AuditEntry } from '@/api';
import { errorMessage } from '@/utils/format';

const PAGE_SIZE = 50;
const items = ref<AuditEntry[]>([]);
const total = ref(0);
const loading = ref(false);
const page = ref(1);
const filter = reactive({ entity: '', action: '' });

const ENTITY_LABELS: Record<string, string> = {
  account: '账户', tx: '流水', category: '分类', counterparty: '往来单位', batch: '批次', contract: '合同',
  project: '项目', region: '地市', import_batch: '流水导入', user: '用户', backup: '数据库备份'
};
const ACTION_LABELS: Record<string, string> = {
  create: '新增', update: '修改', delete: '删除', archive: '归档', seal: '存档', unseal: '取消存档', attach: '上传文件',
  detach: '删除文件', adjust_amount: '调整金额', batch_recalc: '批量计算', commit: '导入', revert: '撤销导入', restore: '恢复',
  import_create: '导入新增', import_update: '导入更新', login: '登录', change_password: '修改密码', reset_password: '重置密码', unlock: '解锁账号',
  bootstrap_admin: '初始化管理员', download: '下载备份', request: '请求立即备份'
};

async function load() {
  loading.value = true;
  try {
    const res = await api.audit.list({
      entity: filter.entity || undefined,
      action: filter.action || undefined,
      limit: PAGE_SIZE,
      offset: (page.value - 1) * PAGE_SIZE
    });
    items.value = res.items;
    total.value = res.total;
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    loading.value = false;
  }
}
onMounted(load);

function search() {
  page.value = 1;
  void load();
}
const when = (iso: string) => iso.slice(0, 19).replace('T', ' ');
/** 单元格里显示的一行紧凑 JSON（过长由 CSS 省略） */
const full = (p: unknown) => JSON.stringify(p) ?? '';
/** 鼠标悬停时浏览器原生提示显示的内容：带缩进的完整 JSON，便于阅读 */
const detail = (p: unknown) => JSON.stringify(p, null, 2) ?? '';
</script>

<template>
  <div v-loading="loading">
    <div style="display: flex; align-items: center; gap: 8px; margin-bottom: 12px">
      <el-select v-model="filter.entity" clearable placeholder="全部对象" style="width: 160px" @change="search">
        <el-option v-for="(label, key) in ENTITY_LABELS" :key="key" :label="label" :value="key" />
      </el-select>
      <el-select v-model="filter.action" clearable placeholder="全部操作" style="width: 160px" @change="search">
        <el-option v-for="(label, key) in ACTION_LABELS" :key="key" :label="label" :value="key" />
      </el-select>
      <el-button size="large" icon="Refresh" style="margin-left: auto; height: 40px" @click="load">刷新</el-button>
    </div>
    <el-table :data="items" border>
      <el-table-column label="时间" width="250"><template #default="{ row }">{{ when(row.createdAt) }}</template></el-table-column>
      <el-table-column label="操作人" width="130"><template #default="{ row }">{{ row.actorName || '—' }}</template></el-table-column>
      <el-table-column label="对象" width="110"><template #default="{ row }">{{ ENTITY_LABELS[row.entity] ?? row.entity }}</template></el-table-column>
      <el-table-column label="操作" width="160"><template #default="{ row }">{{ ACTION_LABELS[row.action] ?? row.action }}</template></el-table-column>
      <el-table-column label="内容" min-width="300">
        <template #default="{ row }">
          <div class="audit-content" :title="detail(row.payload)">{{ full(row.payload) }}</div>
        </template>
      </el-table-column>
      <template #empty><span>暂无记录</span></template>
    </el-table>
    <div v-if="total > PAGE_SIZE" style="margin-top: 12px; display: flex; justify-content: flex-end">
      <el-pagination v-model:current-page="page" :page-size="PAGE_SIZE" :total="total" layout="total, prev, pager, next" background @current-change="load" />
    </div>
  </div>
</template>

<style scoped>
/* 内容单行显示，超出省略；完整内容走浏览器原生 title 提示 */
.audit-content {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
