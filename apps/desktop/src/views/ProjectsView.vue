<script setup lang="ts">
import { batchTitleOf, type Batch, type ContractDetail, type Project } from '@fm/shared';
import { ElMessage, ElMessageBox } from 'element-plus';
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { api } from '@/api';
import { DEFAULT_PAGE_SIZE, MIN_PAGE_SIZE, PAGE_SIZES } from '@/utils/pagination';
import ProjectBreadcrumb from '@/components/ProjectBreadcrumb.vue';
import FormulaDialog from '@/components/FormulaDialog.vue';
import ProjectEditDialog from '@/components/ProjectEditDialog.vue';
import { errorMessage, reportError, formatMoney } from '@/utils/format';
import { calcFromContractPrice, loadRates, usesSubcontractFields, type FormulaRates } from '@/utils/projectFormula';
import { useProjectRoutes } from '@/utils/projectRoutes';

/**
 * 项目管理第三层：某个合同下的项目进度。
 * 批次、合同由路由参数 batchId / contractId 决定；这里只展示该合同下的项目，所以没有「合同编号」「批次号」筛选。
 * 「正在结算中」与「存档」共用本页：存档（sealed）时整页只读，隐藏新增 / 编辑 / 删除 / 去导入。
 * 合同下显示全部项目（包含已走完和未走完流程的）。
 */
const router = useRouter();
const route = useRoute();
const { sealed, area, names, rootLabel, areaCrumb, withArea } = useProjectRoutes();
/** 安徽铁通不使用 企信支付下家 / 陈沛 / 企信利润（及对应的 支付下家 / 支付陈沛 标记）：表格列、统计、批量计算里都隐藏 */
const showFull = computed(() => usesSubcontractFields(area.value));
const batchId = computed(() => route.params.batchId as string);
const contractId = computed(() => route.params.contractId as string);
const batch = ref<Batch | null>(null);
const contract = ref<ContractDetail | null>(null);
const projects = ref<Project[]>([]);
const loading = ref(false);

const batchTitle = computed(() => (!batch.value ? '…' : batchTitleOf(batch.value.area, batch.value.batchNo)));
const crumbs = computed(() => [
  areaCrumb.value,
  { label: rootLabel.value, to: { name: names.value.batches, params: withArea() } },
  { label: batchTitle.value, to: { name: names.value.contracts, params: withArea({ batchId: batchId.value }) } },
  { label: contract.value?.contractNo ?? '…' }
]);

async function load() {
  loading.value = true;
  try {
    // 合同/批次不存在（被删除、链接过期）时后端 404：提示后回到上一层
    const [b, c, list] = await Promise.all([
      api.batches.get(batchId.value),
      api.contracts.get(contractId.value),
      api.projects.list({ contractId: contractId.value })
    ]);
    // 链接里的区域与批次实际所属区域不一致（如手改地址栏）：回到该区域的批次列表
    if (b.area !== area.value) {
      ElMessage.warning(`该批次属于${b.area}`);
      router.replace({ name: names.value.batches, params: withArea() });
      return;
    }
    // 批次的存档状态与当前页不一致（如在另一处被存档 / 取消存档后用旧链接打开）：回到对应的批次列表
    if ((b.sealedAt !== null) !== sealed.value) {
      ElMessage.warning(sealed.value ? '该批次已不在存档中' : '该批次已存档');
      router.replace({ name: sealed.value ? 'archive-batches' : 'batches', params: withArea() });
      return;
    }
    batch.value = b;
    contract.value = c;
    projects.value = list;
  } catch (e) {
    ElMessage.error(errorMessage(e));
    router.replace({ name: names.value.contracts, params: withArea({ batchId: batchId.value }) });
  } finally {
    loading.value = false;
  }
}

// 同一组件下切换合同（路由参数变化）时重新加载并回到第一页、清空筛选
watch(contractId, () => {
  currentPage.value = 1;
  for (const k of Object.keys(selected) as FilterKey[]) selected[k] = [];
  load();
});

/** 下拉筛选：每列已选值（空数组 = 不筛选）。选项来自当前数据，去重后排序 */
type FilterKey = 'region' | 'shPaid' | 'paidSubcontractor' | 'paidChenPei';
type FlagFilterKey = Exclude<FilterKey, 'region'>;
const FLAG_FILTER_KEYS: FilterKey[] = ['shPaid', 'paidSubcontractor', 'paidChenPei'];
const selected = reactive<Record<FilterKey, unknown[]>>({
  region: [], shPaid: [], paidSubcontractor: [], paidChenPei: []
});

const EMPTY = '__empty__'; // 空值（未填写）的筛选项
const textOf = (v: unknown) => (v === null || v === undefined || v === '' ? EMPTY : v);

function optionsOf(key: 'region') {
  const set = new Set<unknown>(projects.value.map((p) => textOf(p[key])));
  const values = [...set].filter((v) => v !== EMPTY);
  values.sort((a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), 'zh-CN', { numeric: true })));
  const opts = values.map((v) => ({ text: String(v), value: v }));
  if (set.has(EMPTY)) opts.push({ text: '（空）', value: EMPTY });
  return opts;
}
const regionFilters = computed(() => optionsOf('region'));
const yesNoFilters = [
  { text: '是', value: true },
  { text: '否', value: false }
];

/** 筛选后的数据：各列条件之间取「且」，同一列多选取「或」 */
const filtered = computed(() =>
  projects.value.filter((p) =>
    (Object.keys(selected) as FilterKey[]).every((k) => {
      const sel = selected[k];
      if (!sel.length) return true;
      return sel.includes(FLAG_FILTER_KEYS.includes(k) ? p[k as FlagFilterKey] : textOf(p[k]));
    })
  )
);

/** 前端分页：只切分表格显示的行；统计（totals）始终基于全部筛选结果 filtered，不受分页影响 */
const pageSize = ref(DEFAULT_PAGE_SIZE);
const currentPage = ref(1);
const pageRows = computed(() => filtered.value.slice((currentPage.value - 1) * pageSize.value, currentPage.value * pageSize.value));

function onFilterChange(filters: Record<string, unknown[]>) {
  for (const [col, vals] of Object.entries(filters)) {
    // column-key 即字段名
    if (col in selected) selected[col as FilterKey] = vals;
  }
  currentPage.value = 1; // 筛选条件变了，回到第一页
}

// 数据重新加载后结果变少时，当前页可能越界：夹回最后一页
watch(
  () => filtered.value.length,
  (len) => {
    const last = Math.max(1, Math.ceil(len / pageSize.value));
    if (currentPage.value > last) currentPage.value = last;
  }
);

/** 统计：对筛选结果的整数分直接求和，不做浮点运算 */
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

// ---------- 批量计算：勾选项目，按合同价和公式重算 企信实收 / 企信支付下家 / 陈沛 / 企信利润 ----------
// 已入账的字段也会重算：确认后后端同步调整记账流水里对应那笔的金额，并在流水备注留下记录
const rates = ref<FormulaRates>(loadRates());
const formulaVisible = ref(false);
const checked = ref<Project[]>([]); // 勾选的项目（跨分页保留，靠 row-key + reserve-selection）

type AmountField = 'qxReceived' | 'qxSubcontractFee' | 'chenPei' | 'qxProfit';
const ALL_AMOUNT_FIELDS: Array<{ key: AmountField; label: string; posted?: 'qx_received' | 'paid_subcontractor' | 'paid_chen_pei' }> = [
  { key: 'qxReceived', label: '企信实收', posted: 'qx_received' },
  { key: 'qxSubcontractFee', label: '企信支付下家', posted: 'paid_subcontractor' },
  { key: 'chenPei', label: '陈沛', posted: 'paid_chen_pei' },
  { key: 'qxProfit', label: '企信利润' }
];
/** 当前区域参与批量计算对比的字段：安徽铁通只有企信实收 */
const AMOUNT_FIELDS = computed(() => (showFull.value ? ALL_AMOUNT_FIELDS : ALL_AMOUNT_FIELDS.slice(0, 1)));

const recalc = reactive({ visible: false, saving: false });
/** 预览行：每个勾选项目按当前公式算出的新金额，以及相对旧金额有变化的字段 */
const recalcRows = computed(() =>
  checked.value.map((p) => {
    const r = calcFromContractPrice(p.contractPrice, rates.value, area.value);
    // 安徽铁通只重算企信实收；不使用的三项沿用项目当前值（不改动，也不触碰可能已有的入账流水）
    const next: Record<AmountField, number> = showFull.value
      ? { qxReceived: r.qxReceived, qxSubcontractFee: r.qxSubcontractFee, chenPei: r.chenPei, qxProfit: r.qxProfit }
      : { qxReceived: r.qxReceived, qxSubcontractFee: p.qxSubcontractFee, chenPei: p.chenPei, qxProfit: p.qxProfit };
    const changes = AMOUNT_FIELDS.value.filter((f) => next[f.key] !== p[f.key]).map((f) => ({
      ...f,
      from: p[f.key],
      to: next[f.key],
      /** 已入账：确认后会同步调整记账流水 */
      posted: !!f.posted && p.postedKinds.includes(f.posted),
      /** 已入账字段重算为 0：后端会拒绝（流水金额不能为 0） */
      invalid: !!f.posted && p.postedKinds.includes(f.posted) && next[f.key] <= 0
    }));
    return { project: p, next, changes };
  })
);
const recalcStats = computed(() => ({
  changed: recalcRows.value.filter((r) => r.changes.length > 0).length,
  posted: recalcRows.value.reduce((n, r) => n + r.changes.filter((c) => c.posted).length, 0),
  invalid: recalcRows.value.reduce((n, r) => n + r.changes.filter((c) => c.invalid).length, 0)
}));

function openRecalc() {
  if (checked.value.length === 0) return ElMessage.warning('请先勾选要计算的项目');
  rates.value = loadRates(); // 取最新保存的公式（可能在别处维护过）
  recalc.visible = true;
}

async function confirmRecalc() {
  if (recalcStats.value.invalid > 0) return ElMessage.warning('有已入账字段计算后的金额为 0，无法调整流水，请先处理或取消勾选这些项目');
  recalc.saving = true;
  try {
    const res = await api.projects.batchRecalc(
      recalcRows.value.map((r) => ({ id: r.project.id, version: r.project.version, ...r.next }))
    );
    ElMessage.success(
      res.adjustedTransactions > 0
        ? `已计算 ${res.projects.length} 个项目，并调整了 ${res.adjustedTransactions} 笔已入账流水的金额`
        : `已计算 ${res.projects.length} 个项目`
    );
    recalc.visible = false;
    tableRef.value?.clearSelection();
    await load();
  } catch (e) {
    await reportError(e, async () => { recalc.visible = false; tableRef.value?.clearSelection(); await load(); });
  } finally {
    recalc.saving = false;
  }
}
const tableRef = ref<{ clearSelection: () => void }>();

// ---------- 编辑项目（弹窗）：原项目详情页的全部功能；保存/删除后刷新本页 ----------
const edit = reactive({ visible: false, projectId: '' });
function openEdit(p: Project) {
  edit.projectId = p.id;
  edit.visible = true;
}

/** 删除 = 归档（不物理删除）；已入账的项目后端会拒绝（409），需先在编辑里回退入账 */
async function removeProject(p: Project) {
  try {
    await ElMessageBox.confirm(`确认删除项目「${p.name}」？删除后将不再显示在项目列表中。`, '删除项目', {
      type: 'warning',
      confirmButtonText: '确认删除',
      cancelButtonText: '取消',
      confirmButtonClass: 'el-button--danger'
    });
  } catch {
    return; // 用户取消
  }
  try {
    await api.projects.archive(p.id, p.version);
    ElMessage.success('已删除');
    await load();
  } catch (e) {
    await reportError(e, load);
  }
}

// ---------- 新增项目：从未结算项目表（未归入合同的项目）中挑选，加入当前合同 ----------
// 项目归入合同 = 变为已结算项目，不入账；入账在编辑项目里把「企信收到钱」切换为是时发生
const add = reactive({ visible: false, loading: false, saving: false, keyword: '' });
const candidates = ref<Project[]>([]);
const picked = ref<Project[]>([]);

const shownCandidates = computed(() => {
  const k = add.keyword.trim();
  return k ? candidates.value.filter((p) => p.name.includes(k) || p.region.includes(k)) : candidates.value;
});

async function openAdd() {
  add.visible = true;
  add.loading = true;
  add.keyword = '';
  picked.value = [];
  try {
    candidates.value = await api.projects.list({ settled: false, area: area.value });
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    add.loading = false;
  }
}

async function confirmAdd() {
  const c = contract.value;
  if (!c) return;
  if (picked.value.length === 0) return ElMessage.warning('请至少选择一个项目');
  add.saving = true;
  try {
    // 新加入的项目沿用它原有的合同价；合同里已有项目按当前价原样带上（不改动）。批次、合同编号保持不变
    await api.contracts.update(c.id, {
      version: c.version,
      contractNo: c.contractNo,
      projects: [
        ...c.projects.map((p) => ({ projectId: p.id, contractPrice: p.contractPrice })),
        ...picked.value.map((p) => ({ projectId: p.id, contractPrice: p.contractPrice }))
      ]
    });
    ElMessage.success(`已新增 ${picked.value.length} 个项目`);
    add.visible = false;
    await load();
  } catch (e) {
    await reportError(e, async () => { add.visible = false; await load(); });
  } finally {
    add.saving = false;
  }
}

onMounted(load);
</script>

<template>
  <div>
    <ProjectBreadcrumb :items="crumbs" />

    <!-- 「去导入」放到顶部标题栏右侧 -->
    <Teleport v-if="!sealed" to="#header-actions">
      <el-button icon="Upload" @click="router.push({ name: 'import' })">去导入</el-button>
    </Teleport>

    <div class="page-toolbar">
      <el-button v-if="!sealed" type="primary" icon="Plus" @click="openAdd">新增项目</el-button>
      <span class="hint">合同 {{ contract?.contractNo }}（{{ batchTitle }}）</span>
      <el-tag v-if="sealed" type="info" style="margin-left: 12px">存档只读</el-tag>
      <!-- 批量计算：同一行靠右；勾选项目后按合同价与公式重算金额 -->
      <span v-if="!sealed" class="toolbar-right">
        <el-button link type="primary" icon="Setting" @click="formulaVisible = true">公式维护</el-button>
        <el-button type="primary" plain icon="Cpu" :disabled="checked.length === 0" @click="openRecalc">
          批量计算{{ checked.length ? `（${checked.length}）` : '' }}
        </el-button>
      </span>
    </div>

    <div class="summary-bar">
      <span class="summary-count">共 {{ filtered.length }} / {{ projects.length }} 个项目</span>
      <span v-for="s in summaryItems" :key="s.label" class="summary-item">
        <span class="summary-label">{{ s.label }}</span>
        <b :class="`summary-${s.color}`">{{ formatMoney(s.value) }}</b>
      </span>
    </div>

    <el-table
      ref="tableRef"
      v-loading="loading"
      :data="pageRows"
      row-key="id"
      border
      class="project-table"
      empty-text="该合同下暂无项目"
      @filter-change="onFilterChange"
      @selection-change="checked = $event"
    >
      <el-table-column v-if="!sealed" type="selection" width="50" :reserve-selection="true" />
      <el-table-column prop="region" column-key="region" label="地市" :width="showFull ? 96 : 110" :filters="regionFilters" :filter-method="() => true" filter-multiple />
      <el-table-column prop="name" label="项目名称" :min-width="showFull ? 200 : 260" class-name="name-cell" />
      <el-table-column label="合同价" width="130">
        <template #default="{ row }">{{ formatMoney(row.contractPrice) }}</template>
      </el-table-column>
      <el-table-column label="企信实收" :width="showFull ? 124 : 140">
        <template #default="{ row }">{{ formatMoney(row.qxReceived) }}</template>
      </el-table-column>
      <el-table-column v-if="showFull" label="企信支付下家" width="148">
        <template #default="{ row }">{{ formatMoney(row.qxSubcontractFee) }}</template>
      </el-table-column>
      <el-table-column v-if="showFull" label="陈沛" width="120">
        <template #default="{ row }">{{ formatMoney(row.chenPei) }}</template>
      </el-table-column>
      <el-table-column v-if="showFull" label="企信利润" width="124">
        <template #default="{ row }">{{ formatMoney(row.qxProfit) }}</template>
      </el-table-column>
      <!-- 是否结算由合同字段决定：合同下的项目都是已结算项目 -->
      <el-table-column column-key="shPaid" label="企信收到钱" width="146" :filters="yesNoFilters" :filter-method="() => true">
        <template #default="{ row }">
          <el-icon v-if="row.shPaid" class="flag-yes" title="是"><Select /></el-icon>
          <el-icon v-else class="flag-no" title="否"><CloseBold /></el-icon>
        </template>
      </el-table-column>
      <el-table-column v-if="showFull" column-key="paidSubcontractor" label="支付下家" width="130" :filters="yesNoFilters" :filter-method="() => true">
        <template #default="{ row }">
          <el-icon v-if="row.paidSubcontractor" class="flag-yes" title="是"><Select /></el-icon>
          <el-icon v-else class="flag-no" title="否"><CloseBold /></el-icon>
        </template>
      </el-table-column>
      <el-table-column v-if="showFull" column-key="paidChenPei" label="支付陈沛" width="130" :filters="yesNoFilters" :filter-method="() => true">
        <template #default="{ row }">
          <el-icon v-if="row.paidChenPei" class="flag-yes" title="是"><Select /></el-icon>
          <el-icon v-else class="flag-no" title="否"><CloseBold /></el-icon>
        </template>
      </el-table-column>
      <!-- 安徽铁通：没有支付下家 / 陈沛 / 利润，在企信收到钱之后展示备注 -->
      <el-table-column v-if="!showFull" prop="note" label="备注" min-width="260" show-overflow-tooltip />
      <el-table-column v-if="!sealed" label="操作" width="140" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" @click="openEdit(row)">编辑</el-button>
          <el-button link type="danger" @click="removeProject(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>

    <el-pagination
      v-if="filtered.length > MIN_PAGE_SIZE"
      v-model:current-page="currentPage"
      v-model:page-size="pageSize"
      :page-sizes="PAGE_SIZES"
      :total="filtered.length"
      layout="total, prev, pager, next, sizes"
      background
      @size-change="currentPage = 1"
      style="margin-top: 16px; justify-content: flex-end"
    />

    <ProjectEditDialog v-if="!sealed" v-model="edit.visible" :project-id="edit.projectId" @saved="load" />

    <FormulaDialog v-if="!sealed" v-model="formulaVisible" :rates="rates" :area="area" @update:rates="(r) => (rates = r)" />

    <el-dialog
      v-if="!sealed"
      v-model="recalc.visible"
      title="批量计算"
      width="900px"
      append-to-body
      draggable
      destroy-on-close
      align-center
      :close-on-click-modal="false"
    >
      <el-alert type="warning" show-icon :closable="false" style="margin-bottom: 12px">
        <template #title>
          {{ showFull ? '将按各项目的合同价和当前公式重算 企信实收、企信支付下家、陈沛、企信利润（合同价和「是/否」标记不变）。' : '将按各项目的合同价和当前公式重算 企信实收（合同价和「是/否」标记不变）。' }}
        </template>
        <template v-if="recalcStats.posted > 0">
          <b>会影响已入账的金额：</b>有 {{ recalcStats.posted }} 个已入账的金额会随之变化，确认后会同步修改记账流水里对应那笔的金额（账户余额随之变化），并在流水备注里留下修改记录。
        </template>
        <template v-else>所选项目的变化金额都还没有入账，不会影响记账流水。</template>
      </el-alert>
      <el-alert v-if="recalcStats.invalid > 0" type="error" show-icon :closable="false" style="margin-bottom: 12px"
        title="有已入账的字段计算后金额为 0（见标红项），无法调整流水。请取消勾选这些项目，或先在项目里回退对应入账。" />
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
            <div v-for="c in row.changes" :key="c.key" class="recalc-change" :class="{ 'recalc-invalid': c.invalid }">
              {{ c.label }}：{{ formatMoney(c.from) }} → {{ formatMoney(c.to) }}
              <el-tag v-if="c.posted" size="small" type="warning" effect="plain">已入账，将调整流水</el-tag>
            </div>
          </template>
        </el-table-column>
      </el-table>
      <template #footer>
        <el-button @click="recalc.visible = false">取消</el-button>
        <el-button type="primary" :loading="recalc.saving" :disabled="recalcStats.invalid > 0" @click="confirmRecalc">
          确认计算（{{ recalcStats.changed }} 个项目有变化）
        </el-button>
      </template>
    </el-dialog>

    <el-dialog v-if="!sealed" v-model="add.visible" title="添加项目" width="760px" append-to-body draggable destroy-on-close align-center :close-on-click-modal="false">
      <el-input
        v-model="add.keyword"
        clearable
        placeholder="按项目名称 / 地市筛选（仅显示未结算项目：尚未归入合同）"
        style="margin-bottom: 8px"
      />
      <el-table
        v-loading="add.loading"
        :data="shownCandidates"
        border
        height="300"
        row-key="id"
        empty-text="没有可添加的项目：请先在「未结算项目」中新建项目"
        @selection-change="picked = $event"
      >
        <el-table-column type="selection" width="50" :reserve-selection="true" />
        <el-table-column prop="region" label="地市" width="80" />
        <el-table-column prop="name" label="项目名称" min-width="220" show-overflow-tooltip />
        <el-table-column label="企信实收" width="150" align="right">
          <template #default="{ row }">{{ formatMoney(row.qxReceived) }}</template>
        </el-table-column>
      </el-table>
      <div class="settle-tip">项目加入合同即成为已结算项目，此时不入账；需要入账时，在项目的编辑里把「企信收到钱」切换为是</div>
      <template #footer>
        <el-button @click="add.visible = false">取消</el-button>
        <el-button type="primary" :loading="add.saving" :disabled="picked.length === 0" @click="confirmAdd">添加 {{ picked.length || '' }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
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
.hint {
  margin-left: 12px;
  font-size: 18px;
  color: var(--el-text-color-secondary);
}
/* 批量计算按钮与「新增项目」同一行，靠右 */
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
.recalc-invalid {
  color: #f56c6c;
}
.summary-red {
  color: #f56c6c;
}
.summary-green {
  color: #67c23a;
}
.summary-label {
  margin-right: 8px;
  color: var(--el-text-color-secondary);
}
/* 金额、编号不换行；项目名称列（自适应）单独允许换行：项目名称可能很长，break-all 兼容无空格的中文长串 */
.project-table :deep(td .cell) {
  white-space: nowrap;
}
.project-table :deep(td.name-cell .cell) {
  white-space: normal;
  word-break: break-all;
  line-height: 1.5;
}
/* 表头不换行（「企信收到钱」列等） */
.project-table :deep(th .cell) {
  white-space: nowrap;
}
.settle-tip {
  margin-top: 12px;
  font-size: 16px;
  color: var(--el-text-color-secondary);
}
/* 是/否 图标：绿勾、红叉 */
.flag-yes,
.flag-no {
  font-size: 24px;
  vertical-align: middle;
}
.flag-yes {
  color: #67c23a;
}
.flag-no {
  color: #f56c6c;
}
</style>