<script setup lang="ts">
import type { OverviewSummary, PeriodSummary } from '@fm/shared';
import { ElMessage } from 'element-plus';
import { computed, onMounted, ref, watch } from 'vue';
import { api } from '@/api';
import { errorMessage, formatMoney } from '@/utils/format';
import { DEFAULT_PAGE_SIZE, MIN_PAGE_SIZE, PAGE_SIZES } from '@/utils/pagination';
import { monthRange, PERIOD_TABS, presetRange, type PeriodKey } from '@/utils/period';

const data = ref<OverviewSummary | null>(null);
const integrityOk = ref(true);

// ---------- 指定时间段统计 ----------
const periodKey = ref<PeriodKey>('month');
/** 自定义范围的「暂存值」：只有点「查询」才会真正用于统计 */
const customRange = ref<[string, string] | null>(monthRange(0));
/** 当前生效的统计范围（null = 全部时间） */
const range = ref<[string, string] | null>(presetRange('month'));

function selectPeriod(key: PeriodKey) {
  periodKey.value = key;
  if (key === 'custom') return; // 自定义：等用户选日期后点「查询」
  range.value = presetRange(key);
  loadPeriod();
}
function queryCustom() {
  range.value = customRange.value;
  loadPeriod();
}const period = ref<PeriodSummary | null>(null);
const periodLoading = ref(false);
type DetailRow = { name: string; amount: number; count: number };
type DimTab = 'category' | 'counterparty';
/** 左：支出去向；右：收入来源。各自独立切换「按分类 / 按往来单位」 */
const expenseTab = ref<DimTab>('category');
const incomeTab = ref<DimTab>('category');

/** 按占比由高到低（占比 = 金额 / 合计，合计相同，所以直接按金额降序）；不改原数组，先排序再分页 */
const byAmountDesc = <T extends { amount: number }>(rows: T[]) => [...rows].sort((a, b) => b.amount - a.amount);

const expenseRows = computed<DetailRow[]>(() => {
  const p = period.value;
  if (!p) return [];
  return byAmountDesc(
    expenseTab.value === 'category'
      ? p.expenseByCategory.map((x) => ({ name: x.categoryName, amount: x.amount, count: x.count }))
      : p.expenseByCounterparty
  );
});
const incomeRows = computed<DetailRow[]>(() => {
  const p = period.value;
  if (!p) return [];
  return byAmountDesc(
    incomeTab.value === 'category'
      ? p.incomeByCategory.map((x) => ({ name: x.categoryName, amount: x.amount, count: x.count }))
      : p.incomeByCounterparty
  );
});
/** 资金分布：占比按「正余额 / 正余额合计」计算（负余额占比为 0），所以按余额降序，负余额自然沉底 */
const accountRows = computed(() => [...(data.value?.accounts ?? [])].sort((a, b) => b.balance - a.balance));
const expenseTotal = computed(() => expenseRows.value.reduce((s, r) => s + r.amount, 0));
const incomeTotal = computed(() => incomeRows.value.reduce((s, r) => s + r.amount, 0));

// ---------- 三张表各自的前端分页（每页条数共用，可切换） ----------
const pageSize = ref(DEFAULT_PAGE_SIZE);
const accountPage = ref(1);
const incomePage = ref(1);
const expensePage = ref(1);
const borrowPage = ref(1);
const loanPage = ref(1);
const slicePage = <T,>(rows: T[], page: number) => rows.slice((page - 1) * pageSize.value, page * pageSize.value);
const accountPageRows = computed(() => slicePage(accountRows.value, accountPage.value));
const incomePageRows = computed(() => slicePage(incomeRows.value, incomePage.value));
const expensePageRows = computed(() => slicePage(expenseRows.value, expensePage.value));
/** 借款明细：按借款对象（往来单位）的未还余额，后端已按金额降序 */
const borrowRows = computed(() => data.value?.borrow.items ?? []);
const borrowPageRows = computed(() => slicePage(borrowRows.value, borrowPage.value));
/** 贷款明细：按贷款对象（往来单位）的未还余额，后端已按金额降序 */
const loanRows = computed(() => data.value?.loan.items ?? []);
const loanPageRows = computed(() => slicePage(loanRows.value, loanPage.value));
/** 切换每页条数后所有表都回到第 1 页 */
function resetPages() {
  accountPage.value = 1;
  incomePage.value = 1;
  expensePage.value = 1;
  borrowPage.value = 1;
  loanPage.value = 1;
}
/** 序号需跨页连续 */
const indexOf = (page: number) => (i: number) => (page - 1) * pageSize.value + i + 1;
// 切换维度 Tab 后回到第 1 页（时间段变化在 loadPeriod 里重置）
watch(incomeTab, () => (incomePage.value = 1));
watch(expenseTab, () => (expensePage.value = 1));
/** 占比（仅展示）：按整数运算得到千分位再四舍五入，保留一位小数 */
const percentOf = (amount: number, total: number) => {
  if (total <= 0) return '-';
  const permille = Math.floor((amount * 1000 + Math.floor(total / 2)) / total);
  return `${Math.floor(permille / 10)}.${permille % 10}%`;
};

async function loadPeriod() {
  periodLoading.value = true;
  try {
    period.value = await api.overview.period({ from: range.value?.[0], to: range.value?.[1] });
    incomePage.value = 1;
    expensePage.value = 1;
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    periodLoading.value = false;
  }
}

async function load() {
  try {
    const [summary, integrity] = await Promise.all([api.overview.summary(), api.overview.integrity()]);
    data.value = summary;
    integrityOk.value = integrity.ok;
  } catch (e) {
    ElMessage.error(errorMessage(e));
  }
}

onMounted(() => {
  load();
  loadPeriod();
});
</script>

<template>
  <div v-if="data" class="overview-page">
    <el-alert v-if="!integrityOk" type="error" show-icon :closable="false" title="数据完整性检查未通过：存在分录异常的交易，请联系管理员" style="margin-bottom: 16px" />

    <!-- 时间段筛选：页面最顶部 -->
    <div class="period-bar">
      <div class="period-tabs">
        <span
          v-for="t in PERIOD_TABS"
          :key="t.key"
          class="period-tab"
          :class="{ active: periodKey === t.key }"
          @click="selectPeriod(t.key)"
        >{{ t.label }}</span>
      </div>
      <template v-if="periodKey === 'custom'">
        <el-date-picker
          v-model="customRange"
          type="daterange"
          unlink-panels
          clearable
          value-format="YYYY-MM-DD"
          range-separator="~"
          start-placeholder="开始日期"
          end-placeholder="结束日期"
        />
        <el-button type="primary" :loading="periodLoading" @click="queryCustom">查询</el-button>
        <el-text v-if="!customRange" type="info" size="small">未选日期：统计全部时间</el-text>
      </template>
    </div>

    <div class="stat-row">
      <el-card shadow="never" class="stat-card"><el-statistic title="公司现有资金" :value="formatMoney(data.totalBalance)" value-style="color: var(--el-color-primary)" /></el-card>
      <el-card shadow="never" class="stat-card"><el-statistic title="收入" :value="formatMoney(period?.income ?? 0)" value-style="color: #f56c6c" /></el-card>
      <el-card shadow="never" class="stat-card"><el-statistic title="支出" :value="formatMoney(period?.expense ?? 0)" value-style="color: #67c23a" /></el-card>
      <!-- 别人欠企信的（借款未还余额）/ 贷款（未还余额）：分开统计，按往来单位列出，不受时间段影响 -->
      <el-card shadow="never" class="stat-card"><el-statistic title="别人欠企信的" :value="formatMoney(data.borrow.total)" /></el-card>
      <el-card shadow="never" class="stat-card"><el-statistic title="贷款" :value="formatMoney(data.loan.total)" /></el-card>
    </div>

    <el-card shadow="never" class="period-card" v-loading="periodLoading">
      <template v-if="period">        <div class="panes">
          <!-- 资金分布 -->
          <div class="pane">
            <div class="pane-title">资金分布</div>
            <div class="pane-table">
              <el-table :data="accountPageRows" size="small" height="100%" :row-class-name="() => 'tall-row'" empty-text="还没有账户，请先到「账户管理」创建">
                <el-table-column type="index" :index="indexOf(accountPage)" label="#" width="36" />
                <el-table-column prop="name" label="账户" show-overflow-tooltip />
                <el-table-column label="余额" align="right" width="152">
                  <template #default="{ row }"><b :class="row.balance < 0 ? 'money-out' : ''">{{ formatMoney(row.balance) }}</b></template>
                </el-table-column>
              </el-table>
            </div>
            <el-pagination v-model:current-page="accountPage" v-model:page-size="pageSize" :page-sizes="PAGE_SIZES" class="pane-pager" small background layout="prev, pager, next, sizes" :total="data.accounts.length" :hide-on-single-page="data.accounts.length <= MIN_PAGE_SIZE" @size-change="resetPages" />
          </div>

          <!-- 收入来源 -->
          <div class="pane">
            <el-tabs v-model="incomeTab">
              <el-tab-pane label="收入分类" name="category" />
              <el-tab-pane label="收入明细" name="counterparty" />
            </el-tabs>
            <div class="pane-table">
              <el-table :data="incomePageRows" size="small" height="100%" :row-class-name="() => 'tall-row'" empty-text="该时间段没有收入数据">
                <el-table-column type="index" :index="indexOf(incomePage)" label="#" width="36" />
                <el-table-column prop="name" :label="incomeTab === 'category' ? '分类' : '往来单位'" show-overflow-tooltip />
                <el-table-column label="金额" width="132">
                  <template #default="{ row }"><b class="amount-income">{{ formatMoney(row.amount) }}</b></template>
                </el-table-column>
              </el-table>
            </div>
            <el-pagination v-model:current-page="incomePage" v-model:page-size="pageSize" :page-sizes="PAGE_SIZES" class="pane-pager" small background layout="prev, pager, next, sizes" :total="incomeRows.length" :hide-on-single-page="incomeRows.length <= MIN_PAGE_SIZE" @size-change="resetPages" />
          </div>

          <!-- 支出去向 -->
          <div class="pane">
            <el-tabs v-model="expenseTab">
              <el-tab-pane label="支出分类" name="category" />
              <el-tab-pane label="支出明细" name="counterparty" />
            </el-tabs>
            <div class="pane-table">
              <el-table :data="expensePageRows" size="small" height="100%" :row-class-name="() => 'tall-row'" empty-text="该时间段没有支出数据">
                <el-table-column type="index" :index="indexOf(expensePage)" label="#" width="36" />
                <el-table-column prop="name" :label="expenseTab === 'category' ? '分类' : '往来单位'" show-overflow-tooltip />
                <el-table-column label="金额" width="132">
                  <template #default="{ row }"><b class="amount-expense">{{ formatMoney(row.amount) }}</b></template>
                </el-table-column>
              </el-table>
            </div>
            <el-pagination v-model:current-page="expensePage" v-model:page-size="pageSize" :page-sizes="PAGE_SIZES" class="pane-pager" small background layout="prev, pager, next, sizes" :total="expenseRows.length" :hide-on-single-page="expenseRows.length <= MIN_PAGE_SIZE" @size-change="resetPages" />
          </div>

          <!-- 借款明细：按借款对象（往来单位）的未还余额（借出 − 别人已还），不受时间段影响 -->
          <div class="pane">
            <div class="pane-title">别人欠企信明细</div>
            <div class="pane-table">
              <el-table :data="borrowPageRows" size="small" height="100%" :row-class-name="() => 'tall-row'" empty-text="暂无借款记录">
                <el-table-column type="index" :index="indexOf(borrowPage)" label="#" width="36" />
                <el-table-column prop="name" label="欠企信对象" show-overflow-tooltip />
                <el-table-column label="金额" width="132">
                  <template #default="{ row }"><b :class="row.amount < 0 ? 'money-out' : ''">{{ formatMoney(row.amount) }}</b></template>
                </el-table-column>
              </el-table>
            </div>
            <el-pagination v-model:current-page="borrowPage" v-model:page-size="pageSize" :page-sizes="PAGE_SIZES" class="pane-pager" small background layout="prev, pager, next, sizes" :total="borrowRows.length" :hide-on-single-page="borrowRows.length <= MIN_PAGE_SIZE" @size-change="resetPages" />
          </div>

          <!-- 贷款明细：按贷款对象（往来单位）的未还余额（贷款 − 还贷），不受时间段影响 -->
          <div class="pane">
            <div class="pane-title">贷款明细</div>
            <div class="pane-table">
              <el-table :data="loanPageRows" size="small" height="100%" :row-class-name="() => 'tall-row'" empty-text="暂无贷款记录">
                <el-table-column type="index" :index="indexOf(loanPage)" label="#" width="36" />
                <el-table-column prop="name" label="贷款对象" show-overflow-tooltip />
                <el-table-column label="金额" width="132">
                  <template #default="{ row }"><b :class="row.amount < 0 ? 'money-out' : ''">{{ formatMoney(row.amount) }}</b></template>
                </el-table-column>
              </el-table>
            </div>
            <el-pagination v-model:current-page="loanPage" v-model:page-size="pageSize" :page-sizes="PAGE_SIZES" class="pane-pager" small background layout="prev, pager, next, sizes" :total="loanRows.length" :hide-on-single-page="loanRows.length <= MIN_PAGE_SIZE" @size-change="resetPages" />
          </div>
        </div>
      </template>
    </el-card>
  </div>
</template>

<style scoped>
/* 页面纵向 flex：筛选条和统计卡片在上，三张表格所在卡片占满剩余高度、分页贴底 */
.overview-page {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 560px;
}
/* 顶部统计卡片：标题和数字居中，字号各加大 5px（默认 14px / 24px） */
.overview-page :deep(.el-statistic) {
  text-align: center;
}
.overview-page :deep(.el-statistic__head) {
  font-weight: 700;
  color: #000;
  font-size: 21px;
}
.overview-page :deep(.el-statistic__content) {
  font-size: 31px;
}
.overview-page :deep(.el-statistic__content .el-statistic__number) {
  font-size: 31px;
}
.period-card {
  flex: 1;
  min-height: 0;
}
.period-card :deep(.el-card__body) {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  padding: 24px 28px 20px;
}
.period-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 20px;
  margin-bottom: 20px;
}
/* 时间段 Tab：文字 + 选中底部蓝条 */
.period-tabs {
  display: flex;
  align-items: stretch;
  gap: 8px;
}
.period-tab {
  position: relative;
  padding: 0 14px;
  line-height: 32px;
  cursor: pointer;
  color: var(--el-text-color-regular);
  user-select: none;
}
.period-tab:hover {
  color: var(--el-color-primary);
}
.period-tab.active {
  color: var(--el-color-primary);
  font-weight: 600;
}
.period-tab.active::after {
  content: '';
  position: absolute;
  left: 14px;
  right: 14px;
  bottom: -2px;
  height: 2px;
  border-radius: 1px;
  background: var(--el-color-primary);
}
/* 五张统计卡片等宽等高 */
.stat-row {
  flex: none;
  display: flex;
  gap: 20px;
  margin-bottom: 20px;
}
.stat-card {
  flex: 1 1 0;
  min-width: 0;
}
/* 统计卡片内部：加大上下内边距，标题与数字之间留白 */
.stat-card :deep(.el-card__body) {
  padding: 26px 20px;
}
.stat-card :deep(.el-statistic__head) {
  margin-bottom: 14px;
}
/* 日期范围选择器宽度：用官方变量控制，并禁止在 flex 行里被拉伸 */
.period-bar :deep(.el-date-editor.el-input__wrapper) {
  --el-date-editor-width: 350px;
  width: 350px;
  flex: none;
}
.panes {
  flex: 1;
  min-height: 0;
  display: flex;
  gap: 32px;
}
.pane {
  flex: 1 1 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.pane-table {
  flex: 1;
  min-height: 0;
}
.pane-pager {
  flex: none;
  justify-content: center;
  margin-top: 16px;
}
/* 金额、序号、表头一律不换行：字号加大后窄列里的数字被拆成两行很难看 */
.pane :deep(.el-table .cell) {
  white-space: nowrap;
}
/* 行高加高 */
.pane :deep(.tall-row td.el-table__cell) {
  padding: 14px 0;
}
.pane :deep(.el-table__header th.el-table__cell) {
  padding: 14px 0;
}
/* 与 el-tabs 头部同高并带同样的底线，使三栏表格顶部对齐 */
.pane-title {
  flex: none;
  height: 40px;
  line-height: 40px;
  margin-bottom: 20px;
  font-size: 20px;
  color: var(--el-color-primary);
  border-bottom: 2px solid var(--el-border-color-light);
}
.pane :deep(.el-tabs) {
  flex: none;
}
.amount-income {
  color: #f56c6c;
}
.amount-expense {
  color: #67c23a;
}
</style>