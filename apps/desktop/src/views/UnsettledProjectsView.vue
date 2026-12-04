<script setup lang="ts">
/**
 * 项目管理 → 未结算项目：总表。
 * 项目只有一张表（project），是否结算由「合同」字段是否有值区分：本表只展示没有合同的项目
 * （归入合同后即成为已结算项目，之后出现在「正在结算中」里；批次存档后出现在「存档」里）。
 * 区域（甘肃电信 / 安徽铁通）由侧边栏菜单区分，表里不显示区域列，新建 / 编辑弹窗里也不选区域（一律取当前菜单的区域）。
 * 字段：地市（表头下拉筛选）、项目名称、合同价、企信实收、企信支付下家、陈沛、企信利润、操作（编辑/删除）。
 * 金额表单用「元」字符串编辑，提交时用 toCents 转整数分，不做浮点运算。
 */
import type { Project } from '@fm/shared';
import { ElMessage, ElMessageBox, type FormInstance, type FormRules } from 'element-plus';
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { api } from '@/api';
import { DEFAULT_PAGE_SIZE, PAGE_SIZES } from '@/utils/pagination';
import { errorMessage, reportError, formatMoney, fromCents, toCents } from '@/utils/format';
import FormulaDialog from '@/components/FormulaDialog.vue';
import { calcFromContractPrice, loadRates, usesSubcontractFields, type FormulaRates } from '@/utils/projectFormula';
import { useProjectRoutes } from '@/utils/projectRoutes';

/** 当前区域（甘肃电信 / 安徽铁通）由侧边栏菜单 / 路径参数决定：本页只展示该区域下没有合同的项目 */
const { area } = useProjectRoutes();
/** 安徽铁通不使用 企信支付下家 / 陈沛 / 企信利润：表格列、统计、表单、批量计算里都隐藏（金额恒为 0） */
const showFull = computed(() => usesSubcontractFields(area.value));
const rows = ref<Project[]>([]);
const loading = ref(false);

async function load() {
  loading.value = true;
  try {
    // 只取没有合同、且属于当前区域的项目
    rows.value = await api.projects.list({ settled: false, area: area.value });
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    loading.value = false;
  }
}

// ---------- 地市下拉筛选（表头漏斗，多选；地市空值显示为「（空）」） ----------
const EMPTY = '__empty__';
const selectedRegions = ref<string[]>([]);
const regionFilters = computed(() => {
  const set = new Set(rows.value.map((p) => p.region || EMPTY));
  const opts = [...set]
    .filter((v) => v !== EMPTY)
    .sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
    .map((v) => ({ text: v, value: v }));
  if (set.has(EMPTY)) opts.push({ text: '（空）', value: EMPTY });
  return opts;
});
/** 筛选后的数据：同一列多选取「或」；未选 = 不筛选 */
const filtered = computed(() =>
  rows.value.filter((p) => selectedRegions.value.length === 0 || selectedRegions.value.includes(p.region || EMPTY))
);
function onFilterChange(filters: Record<string, unknown[]>) {
  if ('region' in filters) selectedRegions.value = filters.region as string[];
  currentPage.value = 1; // 筛选条件变了，回到第一页
}

// ---------- 前端分页 ----------
const pageSize = ref(DEFAULT_PAGE_SIZE);
const currentPage = ref(1);
const pageRows = computed(() => filtered.value.slice((currentPage.value - 1) * pageSize.value, currentPage.value * pageSize.value));

// 数据重新加载后结果变少时，当前页可能越界：夹回最后一页
watch(
  () => filtered.value.length,
  (len) => {
    const last = Math.max(1, Math.ceil(len / pageSize.value));
    if (currentPage.value > last) currentPage.value = last;
  }
);

/** 统计：对当前筛选结果的整数分直接求和，不做浮点运算；不受分页影响 */
const totals = computed(() => {
  const t = { contractPrice: 0, qxReceived: 0, qxSubcontractFee: 0, chenPei: 0, qxProfit: 0 };
  for (const p of filtered.value) {
    t.contractPrice += p.contractPrice;
    t.qxReceived += p.qxReceived;
    t.qxSubcontractFee += p.qxSubcontractFee;
    t.chenPei += p.chenPei;
    t.qxProfit += p.qxProfit;
  }
  return t;
});
const summaryItems = computed(() => [
  { label: '合同价', value: totals.value.contractPrice, color: 'green' },
  { label: '企信实收', value: totals.value.qxReceived, color: 'green' },
  ...(showFull.value
    ? [
        { label: '企信支付下家', value: totals.value.qxSubcontractFee, color: 'red' },
        { label: '陈沛', value: totals.value.chenPei, color: 'red' },
        { label: '企信利润', value: totals.value.qxProfit, color: 'green' }
      ]
    : [])
]);

// ---------- 新增 / 编辑 ----------
interface FormState {
  region: string;
  name: string;
  contractPrice: string;
  qxReceived: string;
  qxSubcontractFee: string;
  chenPei: string;
  qxProfit: string;
  note: string;
}
const emptyForm = (): FormState => ({
  region: '',
  name: '',
  contractPrice: '0.00',
  qxReceived: '0.00',
  qxSubcontractFee: '0.00',
  chenPei: '0.00',
  qxProfit: '0.00',
  note: ''
});

const dlg = reactive({ visible: false, saving: false, editing: null as Project | null });
const form = reactive<FormState>(emptyForm());
const formRef = ref<FormInstance>();

/** 金额校验：非负，最多两位小数 */
const moneyRule = (label: string) => ({
  validator: (_r: unknown, v: string, cb: (e?: Error) => void) => {
    if (!/^\d+(\.\d{1,2})?$/.test(String(v ?? '').trim())) cb(new Error(`${label}请输入非负金额，最多两位小数`));
    else cb();
  },
  trigger: 'blur'
});
const rules: FormRules<FormState> = {
  // 地市必填：从「设置 → 区域管理」的字典里选
  region: [{ required: true, whitespace: true, message: '请选择地市', trigger: 'change' }],
  name: [{ required: true, whitespace: true, message: '请输入项目名称', trigger: 'blur' }],
  // 合同价必填：不能为空（金额格式校验同其他金额）
  contractPrice: [{ required: true, whitespace: true, message: '请输入合同价', trigger: 'blur' }, moneyRule('合同价')],
  qxReceived: [moneyRule('企信实收')],
  qxSubcontractFee: [moneyRule('企信支付下家')],
  chenPei: [moneyRule('陈沛')],
  qxProfit: [moneyRule('企信利润')]
};

// ---------- 地市下拉：从「设置 → 区域管理」维护的当前区域地市字典中选择 ----------
const regionOptions = ref<string[]>([]);
/** 编辑时当前地市即使不在字典里（如已从字典删除）也要能显示 */
const regionChoices = computed(() =>
  form.region && !regionOptions.value.includes(form.region) ? [...regionOptions.value, form.region] : regionOptions.value
);
async function loadRegions() {
  try {
    regionOptions.value = (await api.regions.list(area.value)).map((r) => r.name);
  } catch (e) {
    ElMessage.error(errorMessage(e));
  }
}

function openCreate() {
  dlg.editing = null;
  Object.assign(form, emptyForm());
  // 新建项目合同价必填：不预填 0.00，由用户输入
  form.contractPrice = '';
  dlg.visible = true; // 弹窗 destroy-on-close：每次打开表单都是全新挂载，校验提示不会残留
  loadRegions();
}
function openEdit(p: Project) {
  dlg.editing = p;
  loadRegions();
  Object.assign(form, {
    region: p.region,
    name: p.name,
    contractPrice: fromCents(p.contractPrice),
    qxReceived: fromCents(p.qxReceived),
    qxSubcontractFee: fromCents(p.qxSubcontractFee),
    chenPei: fromCents(p.chenPei),
    qxProfit: fromCents(p.qxProfit),
    note: p.note
  });
  dlg.visible = true;
}

async function submit() {
  if (!formRef.value) return;
  try {
    await formRef.value.validate();
  } catch {
    return;
  }
  const body = {
    // 区域不在表单里选：本页就是某个区域的菜单，新建 / 编辑的项目一律属于当前区域（甘肃电信 / 安徽铁通）
    area: area.value,
    region: form.region.trim(),
    name: form.name.trim(),
    contractPrice: toCents(form.contractPrice.trim()),
    qxReceived: toCents(form.qxReceived.trim()),
    // 安徽铁通不使用这三项：表单里没有，一律按 0 提交
    qxSubcontractFee: showFull.value ? toCents(form.qxSubcontractFee.trim()) : 0,
    chenPei: showFull.value ? toCents(form.chenPei.trim()) : 0,
    qxProfit: showFull.value ? toCents(form.qxProfit.trim()) : 0,
    note: form.note.trim()
  };
  dlg.saving = true;
  try {
    if (dlg.editing) {
      // 企信收到钱（shPaid）省略 = 保持原值，不触发入账；表单不涉及的字段沿用原值
      await api.projects.update(dlg.editing.id, {
        ...body,
        version: dlg.editing.version,
        paidSubcontractor: dlg.editing.paidSubcontractor,
        paidChenPei: dlg.editing.paidChenPei
      });
      ElMessage.success('已保存');
    } else {
      // 新建的项目：不归属合同，所以出现在本表
      await api.projects.create(body);
      ElMessage.success('已新建项目');
    }
    dlg.visible = false;
    await load();
  } catch (e) {
    await reportError(e, async () => { dlg.visible = false; await load(); });
  } finally {
    dlg.saving = false;
  }
}

async function remove(p: Project) {
  try {
    await ElMessageBox.confirm(`确定删除「${p.name}」吗？`, '删除项目', {
      type: 'warning',
      confirmButtonText: '删除',
      cancelButtonText: '取消'
    });
  } catch {
    return; // 取消
  }
  try {
    await api.projects.archive(p.id, p.version);
    ElMessage.success('已删除');
    await load();
    if (pageRows.value.length === 0 && currentPage.value > 1) currentPage.value -= 1;
  } catch (e) {
    await reportError(e, load);
  }
}

// ---------- 公式计算（与已结算项目的编辑弹窗共用同一套公式与费率设置） ----------
const rates = ref<FormulaRates>(loadRates());
const formulaVisible = ref(false);
/** 按合同价和公式计算企信实收、企信支付下家、陈沛、企信利润 */
function calculate() {
  if (!/^\d+(\.\d{1,2})?$/.test(form.contractPrice.trim())) {
    ElMessage.warning('请先输入正确的合同价（非负，最多两位小数）');
    return;
  }
  const r = calcFromContractPrice(toCents(form.contractPrice.trim()), rates.value, area.value);
  form.qxReceived = fromCents(r.qxReceived);
  form.qxSubcontractFee = fromCents(r.qxSubcontractFee);
  form.chenPei = fromCents(r.chenPei);
  form.qxProfit = fromCents(r.qxProfit);
  ElMessage.success('已按公式计算，请确认后保存');
}

// ---------- 批量计算：勾选项目，按合同价和公式重算 企信实收 / 企信支付下家 / 陈沛 / 企信利润 ----------
// 未结算项目没有入账（企信收到钱等标记都不涉及流水），所以这里只改项目上的金额，不影响记账流水
const toolbarFormulaVisible = ref(false);
const checked = ref<Project[]>([]); // 勾选的项目（跨分页保留，靠 row-key + reserve-selection）
const tableRef = ref<{ clearSelection: () => void }>();

type AmountField = 'qxReceived' | 'qxSubcontractFee' | 'chenPei' | 'qxProfit';
const ALL_AMOUNT_FIELDS: Array<{ key: AmountField; label: string }> = [
  { key: 'qxReceived', label: '企信实收' },
  { key: 'qxSubcontractFee', label: '企信支付下家' },
  { key: 'chenPei', label: '陈沛' },
  { key: 'qxProfit', label: '企信利润' }
];
/** 当前区域参与批量计算对比的字段：安徽铁通只有企信实收 */
const AMOUNT_FIELDS = computed(() => (showFull.value ? ALL_AMOUNT_FIELDS : ALL_AMOUNT_FIELDS.slice(0, 1)));

const recalc = reactive({ visible: false, saving: false });
/** 预览行：每个勾选项目按当前公式算出的新金额，以及相对旧金额有变化的字段 */
const recalcRows = computed(() =>
  checked.value.map((p) => {
    const r = calcFromContractPrice(p.contractPrice, rates.value, area.value);
    // 安徽铁通只重算企信实收；不使用的三项沿用项目当前值（不改动）
    const next: Record<AmountField, number> = showFull.value
      ? { qxReceived: r.qxReceived, qxSubcontractFee: r.qxSubcontractFee, chenPei: r.chenPei, qxProfit: r.qxProfit }
      : { qxReceived: r.qxReceived, qxSubcontractFee: p.qxSubcontractFee, chenPei: p.chenPei, qxProfit: p.qxProfit };
    const changes = AMOUNT_FIELDS.value.filter((f) => next[f.key] !== p[f.key]).map((f) => ({ ...f, from: p[f.key], to: next[f.key] }));
    return { project: p, next, changes };
  })
);
const recalcChanged = computed(() => recalcRows.value.filter((r) => r.changes.length > 0).length);

function openRecalc() {
  if (checked.value.length === 0) return ElMessage.warning('请先勾选要计算的项目');
  rates.value = loadRates(); // 取最新保存的公式（可能在别处维护过）
  recalc.visible = true;
}

async function confirmRecalc() {
  recalc.saving = true;
  try {
    const res = await api.projects.batchRecalc(recalcRows.value.map((r) => ({ id: r.project.id, version: r.project.version, ...r.next })));
    ElMessage.success(`已计算 ${res.projects.length} 个项目`);
    recalc.visible = false;
    tableRef.value?.clearSelection();
    await load();
  } catch (e) {
    await reportError(e, async () => { recalc.visible = false; tableRef.value?.clearSelection(); await load(); });
  } finally {
    recalc.saving = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="fill-page">
    <div class="page-toolbar">
      <el-button type="primary" icon="Plus" @click="openCreate">新建项目</el-button>
      <!-- 批量计算：同一行靠右；勾选项目后按合同价与公式重算金额 -->
      <span class="toolbar-right">
        <el-button link type="primary" icon="Setting" @click="toolbarFormulaVisible = true">公式维护</el-button>
        <el-button type="primary" plain icon="Cpu" :disabled="checked.length === 0" @click="openRecalc">
          批量计算{{ checked.length ? `（${checked.length}）` : '' }}
        </el-button>
      </span>
    </div>

    <div class="summary-bar">
      <span class="summary-count">共 {{ filtered.length }} 个项目</span>
      <span v-for="s in summaryItems" :key="s.label" class="summary-item">
        <span class="summary-label">{{ s.label }}</span>
        <b :class="`summary-${s.color}`">{{ formatMoney(s.value) }}</b>
      </span>
    </div>

    <div class="fill-table">
    <el-table
      ref="tableRef"
      v-loading="loading"
      :data="pageRows"
      row-key="id"
      height="100%"
      border
      class="project-table"
      empty-text="暂无项目，点击「新建项目」添加"
      @selection-change="checked = $event"
      @filter-change="onFilterChange"
    >
      <el-table-column type="selection" width="50" :reserve-selection="true" />
      <el-table-column
        prop="region"
        column-key="region"
        label="地市"
        :min-width="showFull ? 110 : 120"
        show-overflow-tooltip
        :filters="regionFilters"
        :filter-method="() => true"
        filter-multiple
      />
      <el-table-column prop="name" label="项目名称" :min-width="showFull ? 200 : 260" class-name="name-cell" />
      <el-table-column label="合同价" :width="showFull ? 130 : 170" align="right">
        <template #default="{ row }">{{ formatMoney(row.contractPrice) }}</template>
      </el-table-column>
      <el-table-column label="企信实收" :width="showFull ? 124 : 170" align="right">
        <template #default="{ row }">{{ formatMoney(row.qxReceived) }}</template>
      </el-table-column>
      <el-table-column v-if="showFull" label="企信支付下家" width="148" align="right">
        <template #default="{ row }">{{ formatMoney(row.qxSubcontractFee) }}</template>
      </el-table-column>
      <el-table-column v-if="showFull" label="陈沛" width="120" align="right">
        <template #default="{ row }">{{ formatMoney(row.chenPei) }}</template>
      </el-table-column>
      <el-table-column v-if="showFull" label="企信利润" width="124" align="right">
        <template #default="{ row }">{{ formatMoney(row.qxProfit) }}</template>
      </el-table-column>
      <!-- 安徽铁通：没有支付下家 / 陈沛 / 利润，展示备注 -->
      <el-table-column v-if="!showFull" prop="note" label="备注" min-width="260" show-overflow-tooltip />
      <el-table-column label="操作" width="130" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" @click="openEdit(row)">编辑</el-button>
          <el-button link type="danger" @click="remove(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>
    </div>

    <el-pagination
      v-model:current-page="currentPage"
      v-model:page-size="pageSize"
      :page-sizes="PAGE_SIZES"
      :total="filtered.length"
      layout="total, prev, pager, next, sizes"
      background
      class="fill-pager"
      @size-change="currentPage = 1"
    />

    <el-dialog
      v-model="dlg.visible"
      :title="dlg.editing ? '编辑项目' : '新建项目'"
      width="620px"
      draggable
      destroy-on-close
      align-center
      :close-on-click-modal="false"
    >
      <el-form ref="formRef" :model="form" :rules="rules" label-width="160px" class="nowrap-label" @submit.prevent>
        <el-form-item label="地市" prop="region">
          <el-select v-model="form.region" class="money-input" filterable clearable placeholder="请选择地市（可在 设置 → 区域管理 中维护）">
            <el-option v-for="r in regionChoices" :key="r" :value="r" :label="r" />
          </el-select>
        </el-form-item>
        <el-form-item label="项目名称" prop="name">
          <el-input v-model="form.name" class="name-input" maxlength="200" />
        </el-form-item>
        <el-form-item label="合同价" prop="contractPrice">
          <el-input v-model="form.contractPrice" class="money-input"><template #prepend>¥</template></el-input>
          <div class="formula-bar">
            <el-button type="primary" plain size="small" icon="Cpu" @click="calculate">计算</el-button>
            <el-button link type="primary" size="small" icon="Setting" @click="formulaVisible = true">公式维护</el-button>
          </div>
        </el-form-item>
        <el-form-item label="企信实收" prop="qxReceived">
          <el-input v-model="form.qxReceived" class="money-input"><template #prepend>¥</template></el-input>
        </el-form-item>
        <el-form-item v-if="showFull" label="企信支付下家" prop="qxSubcontractFee">
          <el-input v-model="form.qxSubcontractFee" class="money-input"><template #prepend>¥</template></el-input>
        </el-form-item>
        <el-form-item v-if="showFull" label="陈沛" prop="chenPei">
          <el-input v-model="form.chenPei" class="money-input"><template #prepend>¥</template></el-input>
        </el-form-item>
        <el-form-item v-if="showFull" label="企信利润" prop="qxProfit">
          <el-input v-model="form.qxProfit" class="money-input"><template #prepend>¥</template></el-input>
        </el-form-item>
        <el-form-item label="备注" prop="note">
          <el-input v-model="form.note" class="name-input" type="textarea" :rows="3" maxlength="500" show-word-limit placeholder="可选" />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="dlg.visible = false">取消</el-button>
        <el-button type="primary" :loading="dlg.saving" @click="submit">保存</el-button>
      </template>

      <FormulaDialog v-model="formulaVisible" :rates="rates" :area="area" @update:rates="(r) => (rates = r)" />
    </el-dialog>

    <FormulaDialog v-model="toolbarFormulaVisible" :rates="rates" :area="area" @update:rates="(r) => (rates = r)" />

    <el-dialog
      v-model="recalc.visible"
      title="批量计算"
      width="900px"
      append-to-body
      draggable
      destroy-on-close
      align-center
      :close-on-click-modal="false"
    >
      <el-alert type="info" show-icon :closable="false" style="margin-bottom: 12px">
        <template #title>
          {{ showFull ? '将按各项目的合同价和当前公式重算 企信实收、企信支付下家、陈沛、企信利润（合同价不变）。' : '将按各项目的合同价和当前公式重算 企信实收（合同价不变）。' }}
        </template>
        未结算项目还没有入账，只修改项目上的金额，不影响记账流水。
      </el-alert>
      <el-table :data="recalcRows" border max-height="380" empty-text="没有勾选项目">
        <el-table-column label="项目名称" min-width="200" show-overflow-tooltip>
          <template #default="{ row }">{{ row.project.name }}</template>
        </el-table-column>
        <el-table-column label="合同价" width="120" align="right">
          <template #default="{ row }">{{ formatMoney(row.project.contractPrice) }}</template>
        </el-table-column>
        <el-table-column label="金额变化（旧 → 新）" min-width="360">
          <template #default="{ row }">
            <div v-if="row.changes.length === 0" class="recalc-same">金额没有变化</div>
            <div v-for="c in row.changes" :key="c.key" class="recalc-change">
              {{ c.label }}：{{ formatMoney(c.from) }} → {{ formatMoney(c.to) }}
            </div>
          </template>
        </el-table-column>
      </el-table>
      <template #footer>
        <el-button @click="recalc.visible = false">取消</el-button>
        <el-button type="primary" :loading="recalc.saving" @click="confirmRecalc">
          确认计算（{{ recalcChanged }} 个项目有变化）
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
/* 统计栏：样式与「正在结算中」项目页一致 */
.summary-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px 28px;
  margin-bottom: 12px;
  padding: 10px 16px;
  background: #fff;
  border: 1px solid var(--el-border-color-light);
  border-radius: 4px;
}
.summary-count {
  color: var(--el-text-color-secondary);
}
.summary-label {
  margin-right: 8px;
  color: var(--el-text-color-secondary);
}
/* 批量计算按钮与「新建项目」同一行，靠右 */
.toolbar-right {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.recalc-change {
  line-height: 1.8;
}
.recalc-same {
  color: var(--el-text-color-secondary);
}
.summary-red {
  color: #f56c6c;
}
.summary-green {
  color: #67c23a;
}
/* 金额、编号不换行；项目名称列单独允许换行并完整显示 */
.project-table :deep(td .cell) {
  white-space: nowrap;
}
.project-table :deep(td.name-cell .cell) {
  white-space: normal;
  word-break: break-all;
  line-height: 1.5;
}
.project-table :deep(th .cell) {
  white-space: nowrap;
}
/* 标签单行显示，不因拥挤换行（label-width 已按最长的「企信支付下家」留足） */
.nowrap-label :deep(.el-form-item__label) {
  white-space: nowrap;
}
/* 公式维护弹窗里「= 企信实收 × [输入框]」保持同一行；表单弹窗的内容区仍可换行（合同价下方的计算按钮要另起一行） */
.formula-form :deep(.el-form-item__content) {
  flex-wrap: nowrap;
  white-space: nowrap;
}
/* 地市、金额输入框固定宽度；项目名称右侧留白，不贴着弹窗右边 */
.money-input {
  width: 240px;
}
.name-input {
  width: calc(100% - 80px);
}
</style>
