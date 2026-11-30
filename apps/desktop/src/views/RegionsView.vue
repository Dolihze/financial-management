<script setup lang="ts">
/**
 * 设置 → 区域管理：按区域（甘肃电信 / 安徽铁通）维护「地市」字典。
 * 两个区域左右并排各一张表（前端分页，每页 20 条），表格撑满页面高度、分页条固定在面板底部；
 * 区域本身固定（见 shared 的 PROJECT_AREAS），不能新增 / 删除。
 * 新增 / 编辑都在弹窗里完成。项目表单里的地市下拉读取这里维护的字典：
 * 重命名地市会同步更新同区域下使用该地市的项目；删除只是从字典里移除（归档），项目上已有的地市文本不变。
 */
import { PROJECT_AREAS, type ProjectArea, type Region } from '@fm/shared';
import { ElMessage, ElMessageBox } from 'element-plus';
import { computed, onMounted, reactive, ref } from 'vue';
import { api } from '@/api';
import { errorMessage } from '@/utils/format';

/** 每页条数（固定 20，不提供切换） */
const PAGE_SIZE = 20;

const all = ref<Region[]>([]);
const loading = ref(false);
const page = reactive<Record<ProjectArea, number>>({ 甘肃电信: 1, 安徽铁通: 1 });

const rowsOf = (a: ProjectArea) => all.value.filter((r) => r.area === a);
const pageRowsOf = (a: ProjectArea) => rowsOf(a).slice((page[a] - 1) * PAGE_SIZE, page[a] * PAGE_SIZE);

async function load() {
  loading.value = true;
  try {
    all.value = await api.regions.list();
    // 删除后当前页可能已空：回退到最后一页
    for (const a of PROJECT_AREAS) {
      const last = Math.max(1, Math.ceil(rowsOf(a).length / PAGE_SIZE));
      if (page[a] > last) page[a] = last;
    }
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    loading.value = false;
  }
}
onMounted(load);

// ---------- 新增 / 编辑（同一个弹窗） ----------
const dlg = reactive({
  visible: false,
  saving: false,
  area: PROJECT_AREAS[0] as ProjectArea,
  /** 编辑时为被编辑的地市；新增时为 null */
  target: null as Region | null,
  name: ''
});
const canSave = computed(() => {
  const name = dlg.name.trim();
  return !!name && (!dlg.target || name !== dlg.target.name);
});

function openCreate(a: ProjectArea) {
  Object.assign(dlg, { visible: true, area: a, target: null, name: '' });
}
function openEdit(r: Region) {
  Object.assign(dlg, { visible: true, area: r.area, target: r, name: r.name });
}

async function save() {
  const name = dlg.name.trim();
  if (!name || dlg.saving) return;
  dlg.saving = true;
  try {
    if (dlg.target) {
      const res = await api.regions.update(dlg.target.id, { name });
      ElMessage.success(res.updatedProjects > 0 ? `已保存，同步更新了 ${res.updatedProjects} 个项目的地市` : '已保存');
    } else {
      await api.regions.create({ area: dlg.area, name });
      ElMessage.success('已新增地市');
    }
    dlg.visible = false;
    await load();
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    dlg.saving = false;
  }
}

async function remove(r: Region) {
  const used = r.usageCount ?? 0;
  const tip =
    used > 0
      ? `地市「${r.name}」已被 ${used} 个项目使用，删除后这些项目的地市文本保持不变，只是下拉里不再提供。确定删除吗？`
      : `确定删除地市「${r.name}」吗？`;
  try {
    await ElMessageBox.confirm(tip, '删除地市', { type: 'warning', confirmButtonText: '删除', cancelButtonText: '取消' });
  } catch {
    return; // 取消
  }
  try {
    await api.regions.remove(r.id);
    await load();
    ElMessage.success('已删除');
  } catch (e) {
    ElMessage.error(errorMessage(e));
  }
}
</script>

<template>
  <div v-loading="loading" class="regions-page">
    <section v-for="a in PROJECT_AREAS" :key="a" class="panel">
      <div class="panel-head">
        <span class="panel-title">{{ a }}</span>
        <el-button type="primary" icon="Plus" @click="openCreate(a)">新增地市</el-button>
      </div>

      <!-- 表格容器 flex:1 撑满剩余高度，表格 height=100% 超出时表体内部滚动（表头固定） -->
      <div class="panel-table">
        <el-table :data="pageRowsOf(a)" border height="100%">
          <!-- 序号跨页连续：第 2 页从 21 开始 -->
          <el-table-column label="序号" type="index" :index="(i: number) => (page[a] - 1) * PAGE_SIZE + i + 1" width="90" />
          <el-table-column label="地市" prop="name" min-width="140" show-overflow-tooltip />
          <el-table-column label="使用项目数" width="150">
            <template #default="{ row }">{{ row.usageCount ?? 0 }}</template>
          </el-table-column>
          <el-table-column label="操作" width="160">
            <template #default="{ row }">
              <el-button link type="primary" @click="openEdit(row)">编辑</el-button>
              <el-button link type="danger" @click="remove(row)">删除</el-button>
            </template>
          </el-table-column>
          <template #empty><span class="empty-text">暂无地市</span></template>
        </el-table>
      </div>

      <!-- 分页条固定在面板底部；总数不超过一页（20 条）时整个容器不渲染，表格自动撑满到面板底部 -->
      <div v-if="rowsOf(a).length > PAGE_SIZE" class="panel-pager">
        <el-pagination
          v-model:current-page="page[a]"
          :page-size="PAGE_SIZE"
          :total="rowsOf(a).length"
          layout="total, prev, pager, next"
          background
        />
      </div>
    </section>

    <el-dialog v-model="dlg.visible" :title="dlg.target ? '编辑地市' : '新增地市'" width="460px" draggable destroy-on-close align-center>
      <el-form label-width="120px" @submit.prevent>
        <el-form-item label="区域"><el-input :model-value="dlg.area" disabled /></el-form-item>
        <el-form-item v-if="dlg.target" label="原名称"><el-input :model-value="dlg.target.name" disabled /></el-form-item>
        <el-form-item :label="dlg.target ? '新名称' : '地市名称'">
          <el-input v-model="dlg.name" maxlength="50" placeholder="请输入地市名称" @keyup.enter="canSave && save()" />
        </el-form-item>
      </el-form>
      <el-alert
        v-if="dlg.target && (dlg.target.usageCount ?? 0) > 0"
        type="warning"
        :closable="false"
        show-icon
        :title="`有 ${dlg.target.usageCount} 个项目使用该地市，保存后这些项目的地市会同步改为新名称`"
      />
      <template #footer>
        <el-button @click="dlg.visible = false">取消</el-button>
        <el-button type="primary" :loading="dlg.saving" :disabled="!canSave" @click="save">
          {{ dlg.target ? '确认修改' : '确定' }}
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
/*
 * el-main 是 display:block、高度由内容决定，百分比高度不生效，所以直接按视口高度算：
 * 100vh - 顶部标题栏 60px（el-header 默认高度）- el-main 上下内边距 2 * 20px。
 * 两个面板 flex 撑满这个高度，只有表格内部滚动，分页条固定在面板底部。
 */
.regions-page {
  display: flex;
  gap: 20px;
  height: calc(100vh - 60px - 40px);
  min-height: 360px;
}
.panel {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.panel-head {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-bottom: 12px;
}
.panel-title {
  font-size: 22px;
  font-weight: 600;
}
.panel-table {
  flex: 1;
  min-height: 0;
}
.empty-text {
  white-space: nowrap;
}
.panel-pager {
  flex: none;
  display: flex;
  justify-content: flex-end;
  align-items: center;
  height: 40px;
  margin-top: 12px;
}
</style>
