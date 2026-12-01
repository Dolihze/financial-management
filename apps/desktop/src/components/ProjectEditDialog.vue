<script setup lang="ts">
import {
  batchTitleOf,
  type Account,
  type Contract,
  type Project,
  type ProjectPostingKind
} from '@fm/shared';
import { ElDatePicker, ElMessage, ElMessageBox, ElOption, ElSelect, type FormInstance, type FormRules } from 'element-plus';
import { computed, h, reactive, ref, watch } from 'vue';
import { api, isVersionConflict } from '@/api';
import FormulaDialog from '@/components/FormulaDialog.vue';
import YesNoRadio from '@/components/YesNoRadio.vue';
import { useBaseStore } from '@/stores/base';
import { errorMessage, formatMoney, fromCents, toCents, today } from '@/utils/format';
import { calcFromContractPrice, loadRates, usesSubcontractFields, type FormulaRates } from '@/utils/projectFormula';

/**
 * 编辑项目（弹窗）：原「项目详情」页的全部功能，搬进弹窗。
 * 保存成功后触发 saved，由父页面刷新列表（删除项目在项目进度表的操作列里）。
 */
const props = defineProps<{ modelValue: boolean; projectId: string }>();
const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void; (e: 'saved'): void }>();
const visible = computed({ get: () => props.modelValue, set: (v) => emit('update:modelValue', v) });
const id = computed(() => props.projectId);
const base = useBaseStore();

const loading = ref(false);
const saving = ref(false);
const project = ref<Project | null>(null);
const formRef = ref<FormInstance>();
/** 安徽铁通不使用 企信支付下家 / 陈沛 / 企信利润（及 支付下家 / 支付陈沛 标记）：界面隐藏，表单值保持不变所以保存不会改动它们 */
const showFull = computed(() => (project.value ? usesSubcontractFields(project.value.area) : false));

/**
 * 详情页可切换的「是/否」字段：对应入账方向、金额列（与后端 POSTING_RULES 一致）。
 * 「企信收到钱」（shPaid）切换为是时，按企信实收入账（收入）；切回否则回退。
 * 已入账后金额仍可修改：保存时后端同步调整对应流水的金额，并在流水备注里留下修改记录。
 */
type FlagKey = 'shPaid' | 'paidSubcontractor' | 'paidChenPei';
type ToggleKey = FlagKey;
type AmountKey = 'qxReceived' | 'qxSubcontractFee' | 'chenPei';
const FLAGS: Record<FlagKey, { label: string; kind: ProjectPostingKind; direction: '收入' | '支出'; amount: AmountKey }> = {
  shPaid: { label: '企信收到钱', kind: 'qx_received', direction: '收入', amount: 'qxReceived' },
  paidSubcontractor: { label: '支付下家', kind: 'paid_subcontractor', direction: '支出', amount: 'qxSubcontractFee' },
  paidChenPei: { label: '支付陈沛', kind: 'paid_chen_pei', direction: '支出', amount: 'chenPei' }
};

/** 该字段当前是否已入账（服务端有对应有效流水）：已入账的金额修改后会同步调整流水 */
const isPosted = (flag: FlagKey) => project.value?.postedKinds.includes(FLAGS[flag].kind) ?? false;

/** 本次保存会改动金额的已入账字段（金额与服务端当前值不同）：用于界面提示与保存前二次确认 */
const adjustedPosted = computed(() => {
  const p = project.value;
  if (!p) return [] as FlagKey[];
  return (Object.keys(FLAGS) as FlagKey[]).filter((k) => isPosted(k) && toCentsSafe(form[FLAGS[k].amount]) !== p[FLAGS[k].amount]);
});

const accounts = ref<Account[]>([]);
/** 可选的合同（下拉）与已有地市（下拉）；批次号随所选合同显示，不单独编辑 */
const contracts = ref<Contract[]>([]);
const regionOptions = ref<string[]>([]);
/**
 * 入账选择（账户 / 日期 / 往来单位）：按字段各存一份，互不覆盖。
 * 每次打开某字段的「切换为是」弹窗都会把它重置为空白（账户）/ 今天（日期）/ 空（往来单位），不沿用别的字段或上一次的选择；
 * 弹窗里编辑的是一份临时草稿 draft，点「确认切换」才写入对应字段，取消则丢弃。
 */
interface PostingDraft {
  accountId: string;
  date: string;
  counterpartyId: string;
}
const postingChoices = reactive<Partial<Record<FlagKey, PostingDraft>>>({});

/** 表单里金额用「元」的字符串编辑，提交时用 toCents 转整数分，不做浮点运算 */
interface FormState {
  contractId: string;
  region: string;
  name: string;
  contractPrice: string;
  qxReceived: string;
  qxSubcontractFee: string;
  chenPei: string;
  qxProfit: string;
  shPaid: boolean;
  paidSubcontractor: boolean;
  paidChenPei: boolean;
  note: string;
}
const form = reactive<FormState>(emptyForm());

function emptyForm(): FormState {
  return {
    contractId: '', region: '', name: '',
    contractPrice: '0.00', qxReceived: '0.00', qxSubcontractFee: '0.00', chenPei: '0.00', qxProfit: '0.00',
    shPaid: false, paidSubcontractor: false, paidChenPei: false, note: ''
  };
}

function fillForm(p: Project) {
  // 表单回到服务端状态：之前为入账选的账户 / 日期 / 往来单位一并作废
  for (const k of Object.keys(postingChoices) as FlagKey[]) delete postingChoices[k];
  Object.assign(form, {
    contractId: p.contractId ?? '', region: p.region, name: p.name,
    contractPrice: fromCents(p.contractPrice), qxReceived: fromCents(p.qxReceived),
    qxSubcontractFee: fromCents(p.qxSubcontractFee), chenPei: fromCents(p.chenPei), qxProfit: fromCents(p.qxProfit),
    shPaid: p.shPaid,
    paidSubcontractor: p.paidSubcontractor, paidChenPei: p.paidChenPei, note: p.note
  });
}

/** 金额校验：非负，最多两位小数 */
const moneyRule = (label: string) => ({
  validator: (_r: unknown, v: string, cb: (e?: Error) => void) => {
    if (!/^\d+(\.\d{1,2})?$/.test(String(v ?? '').trim())) cb(new Error(`${label}请输入非负金额，最多两位小数`));
    else cb();
  },
  trigger: 'blur'
});

const rules: FormRules<FormState> = {
  name: [{ required: true, whitespace: true, message: '请输入项目名称', trigger: 'blur' }],
  contractPrice: [moneyRule('合同价')],
  qxReceived: [moneyRule('企信实收')],
  qxSubcontractFee: [moneyRule('企信支付下家')],
  chenPei: [moneyRule('陈沛')],
  qxProfit: [moneyRule('企信利润')]
};

/** 合同下拉选项：确保项目当前合同一定在列表里（即使列表加载不全也能正常显示） */
const contractOptions = computed(() => {
  const p = project.value;
  if (p?.contractId && !contracts.value.some((c) => c.id === p.contractId)) {
    return [...contracts.value, { id: p.contractId, contractNo: p.contractNo } as Contract];
  }
  return contracts.value;
});
/** 地市下拉选项：已有地市 + 当前输入值（新输入的地市也要能显示） */
const regionChoices = computed(() =>
  form.region && !regionOptions.value.includes(form.region) ? [...regionOptions.value, form.region] : regionOptions.value
);
/** 批次只读，随当前所选合同显示（甘肃电信「第 N 批」，0 号显示为未分批；安徽铁通「2009 年」） */
const batchText = computed(() => {
  const c = contracts.value.find((x) => x.id === form.contractId);
  if (!c) {
    const p = project.value;
    if (!p || p.batchNo === null || p.batchNo === undefined) return '（未分批）';
    return batchTitleOf(p.area, p.batchNo);
  }
  return c.batchNo === 0 && c.area === '甘肃电信' ? '（未分批）' : batchTitleOf(c.area, c.batchNo);
});

/** 与服务端当前数据比较，判断是否有未保存的修改 */
const dirty = computed(() => {
  const p = project.value;
  if (!p) return false;
  const cents = (s: string) => {
    try { return toCents(s || '0'); } catch { return NaN; }
  };
  return (
    form.contractId !== (p.contractId ?? '') || form.region !== p.region || form.name !== p.name ||
    cents(form.contractPrice) !== p.contractPrice || cents(form.qxReceived) !== p.qxReceived ||
    cents(form.qxSubcontractFee) !== p.qxSubcontractFee || cents(form.chenPei) !== p.chenPei || cents(form.qxProfit) !== p.qxProfit ||
    form.shPaid !== p.shPaid ||
    form.paidSubcontractor !== p.paidSubcontractor || form.paidChenPei !== p.paidChenPei ||
    form.note.trim() !== p.note
  );
});

/**
 * 切换 是/否 时的二次确认：
 * - 切到「是」：提示会入账（生成一笔流水），并让用户选择入账账户（账户必填）；
 * - 切到「否」：若该字段已入账，提示会从账单中回退（对应流水删除）；
 *   若只是历史标记（无流水，如 Excel 导入的「是」），提示只修改标记、不影响账务。
 * 这里只确认并改表单，真正的入账/回退在点「保存」时由后端在同一事务里完成。
 */
async function confirmFlag(flag: ToggleKey, next: boolean): Promise<boolean> {
  const meta = FLAGS[flag];
  const amountText = formatMoney(toCentsSafe(form[meta.amount]));
  try {
    if (next) {
      // 每次切换都从空白草稿开始：账户 / 日期 / 往来单位都不沿用别的字段或上一次的选择
      // （别的字段选的账户可能不适用于这一笔，沿用容易误入账）。只有一个账户时没得选，直接默认选中。
      // 弹窗里改的是草稿 draft，点「确认切换」才写入该字段的选择，取消则丢弃。
      const draft = reactive<PostingDraft>({
        accountId: accounts.value.length === 1 ? accounts.value[0]!.id : '',
        date: today(),
        counterpartyId: ''
      });
      // 支出方向叫「出账」账户/日期，收入方向叫「入账」
      const verb = meta.direction === '支出' ? '出账' : '入账';
      // 「支付下家」入账需要指明收款的往来单位（下家）；企信收到钱 / 支付陈沛固定使用内置往来单位，不需要选
      const needCounterparty = flag === 'paidSubcontractor';
      if (needCounterparty) await base.loadCounterparties(); // 往来单位可能刚在流水页增删，取最新的
      /** 一行「标签 + 控件」：标签固定宽度且不换行，控件撑满剩余宽度 */
      const row = (label: string, control: ReturnType<typeof h>, first = false) =>
        h('div', { class: 'posting-row', style: first ? undefined : 'margin-top:8px' }, [h('span', { class: 'posting-label' }, label), control]);
      await ElMessageBox({
        title: `确认切换「${meta.label}」为「是」？`,
        showCancelButton: true,
        draggable: true,
        confirmButtonText: '确认切换',
        cancelButtonText: '取消',
        type: 'warning',
        customClass: 'posting-confirm-box',
        message: () =>
          h('div', null, [
            h('p', { style: 'margin:0 0 8px' }, `切换为「是」并保存后，会产生一笔${meta.direction}：${amountText}。请确认不是误操作。`),
            row(
              `${verb}账户：`,
              h(
                ElSelect,
                {
                  modelValue: draft.accountId,
                  'onUpdate:modelValue': (v: string) => (draft.accountId = v),
                  placeholder: '请选择账户'
                },
                () => accounts.value.map((a) => h(ElOption, { key: a.id, value: a.id, label: `${a.name}（余额 ${formatMoney(a.balance)}）` }))
              ),
              true
            ),
            ...(needCounterparty
              ? [
                  row(
                    '往来单位：',
                    h(
                      ElSelect,
                      {
                        modelValue: draft.counterpartyId,
                        'onUpdate:modelValue': (v: string) => (draft.counterpartyId = v),
                        placeholder: '请选择往来单位（可输入搜索）',
                        filterable: true
                      },
                      () => base.counterparties.map((c) => h(ElOption, { key: c.id, value: c.id, label: c.name }))
                    )
                  )
                ]
              : []),
            row(
              `${verb}日期：`,
              h(ElDatePicker, {
                modelValue: draft.date,
                'onUpdate:modelValue': (v: string | null) => (draft.date = v ?? ''),
                type: 'date',
                valueFormat: 'YYYY-MM-DD',
                format: 'YYYY-MM-DD',
                clearable: false,
                placeholder: '请选择日期'
              })
            )
          ]),
        beforeClose: (action, _inst, done) => {
          if (action === 'confirm' && !draft.accountId) {
            ElMessage.warning(`请选择${verb}账户`);
            return; // 不关闭弹窗
          }
          if (action === 'confirm' && needCounterparty && !draft.counterpartyId) {
            ElMessage.warning('请选择往来单位');
            return;
          }
          if (action === 'confirm' && !/^\d{4}-\d{2}-\d{2}$/.test(draft.date)) {
            ElMessage.warning(`请选择${verb}日期`);
            return;
          }
          done();
        }
      });
      postingChoices[flag] = { ...draft }; // 确认后才记到该字段上（取消时 ElMessageBox 抛出，走 catch，不会执行到这里）
    } else if (isPosted(flag)) {
      await ElMessageBox.confirm(
        `切换为「否」并保存后，之前入账的这笔${meta.direction}（${amountText}）会从账单中回退（对应流水被删除，账户余额随之恢复）。请确认不是误操作。`,
        `确认切换「${meta.label}」为「否」？`,
        { type: 'warning', confirmButtonText: '确认切换', cancelButtonText: '取消' }
      );
    } else {
      await ElMessageBox.confirm(
        `「${meta.label}」目前只是一个标记（没有对应的入账流水），切换为「否」只会修改标记，不影响账务。`,
        `确认切换「${meta.label}」为「否」？`,
        { type: 'info', confirmButtonText: '确认切换', cancelButtonText: '取消' }
      );
    }
    if (!next) delete postingChoices[flag]; // 切回否并确认：丢弃该字段之前选的入账信息（取消则抛出，保持原样）
    return true;
  } catch {
    return false; // 用户取消：保持原值
  }
}

function toCentsSafe(s: string): number {
  try {
    return toCents(s || '0');
  } catch {
    return 0;
  }
}

/** 本次保存中，哪些字段是从否切到是（需要入账） */
const newlyPosted = computed(() => {
  const p = project.value;
  if (!p) return [] as ToggleKey[];
  return (['shPaid', 'paidSubcontractor', 'paidChenPei'] as ToggleKey[]).filter((k) => form[k] && !p[k]);
});
/**
 * 「企信收到钱 / 支付下家 / 支付陈沛」三项只对已结算的项目有意义：未结算项目（未归入合同）隐藏。
 * 例外：只要任意一项已勾选或已入账，就照常显示，避免把已有的数据藏起来。
 * 隐藏只影响界面；表单状态与提交值保持不变，所以保存不会改变这三项（也不会误回退已入账的流水）。
 */
const showPaidFlags = computed(() => {
  const p = project.value;
  if (!p) return false;
  if (p.contractId) return true;
  return (
    p.shPaid || p.paidSubcontractor || p.paidChenPei ||
    isPosted('shPaid') || isPosted('paidSubcontractor') || isPosted('paidChenPei')
  );
});

async function load() {
  loading.value = true;
  project.value = null;
  try {
    const [p, accs, cons, regionList, openBatches] = await Promise.all([
      api.projects.get(id.value), api.accounts.list(), api.contracts.list(), api.regions.list(), api.batches.list(false)
    ]);
    project.value = p;
    accounts.value = accs;
    // 换合同的下拉只列正在结算中的批次下、且与项目同一区域的合同：存档批次只读，项目不能换进去；
    // 甘肃电信的项目不能放进安徽铁通的合同（后端也会拒绝）
    const openIds = new Set(openBatches.map((b) => b.id));
    contracts.value = cons.filter((c) => openIds.has(c.batchId) && c.area === p.area);
    // 地市下拉：「设置 → 区域管理」里该项目所属区域的地市字典
    regionOptions.value = regionList.filter((r) => r.area === p.area).map((r) => r.name);
    fillForm(p);
    formRef.value?.clearValidate();
  } catch (e) {
    ElMessage.error(errorMessage(e));
    visible.value = false; // 项目不存在（已被删除等）：关掉弹窗，不留一个空弹窗
  } finally {
    loading.value = false;
  }
}

// 每次打开都重新拉取最新数据，避免带着上次未保存的残留
watch(
  () => props.modelValue,
  (open) => {
    if (open) load();
  }
);

/** 已入账金额被修改时的二次确认：列出每个字段的 旧金额 → 新金额，说明会影响账户余额并留下流水记录 */
async function confirmAdjust(): Promise<boolean> {
  const p = project.value!;
  const lines = adjustedPosted.value.map((k) => {
    const m = FLAGS[k];
    return h('li', null, `${m.label}（${m.direction}）：${formatMoney(p[m.amount])} → ${formatMoney(toCentsSafe(form[m.amount]))}`);
  });
  try {
    await ElMessageBox({
      title: '确认修改已入账的金额？',
      showCancelButton: true,
      confirmButtonText: '确认修改',
      cancelButtonText: '取消',
      type: 'warning',
      message: () =>
        h('div', null, [
          h('p', { style: 'margin:0 0 8px' }, '以下金额已经入账，保存后会同步修改记账流水里对应那笔的金额，账户余额随之变化：'),
          h('ul', { style: 'margin:0 0 8px;padding-left:20px' }, lines),
          h('p', { style: 'margin:0' }, '每次修改都会在对应流水的备注里留下记录。请确认不是误操作。')
        ])
    });
    return true;
  } catch {
    return false;
  }
}

async function save() {
  if (!(await formRef.value?.validate().catch(() => false))) return;
  // 每个从否切到是的字段都必须有自己的入账选择（切换时确认框里选的）
  for (const k of newlyPosted.value) {
    const c = postingChoices[k];
    if (!c?.accountId) {
      ElMessage.warning(`「${FLAGS[k].label}」切换为「是」需要选择账户，请重新切换并选择`);
      return;
    }
    if (k === 'paidSubcontractor' && !c.counterpartyId) {
      ElMessage.warning('「支付下家」切换为「是」需要选择往来单位，请重新切换并选择');
      return;
    }
  }
  // 已入账字段的金额有修改：提示会同步调整账上的流水金额，确认后才保存
  if (adjustedPosted.value.length > 0 && !(await confirmAdjust())) return;
  const before = project.value?.postedKinds ?? [];
  const adjustedCount = adjustedPosted.value.length;
  saving.value = true;
  try {
    project.value = await api.projects.update(id.value, {
      // 乐观锁：本弹窗打开时加载的项目 version；别人先改过则后端返回 409 VERSION_CONFLICT
      version: project.value!.version,
      // 未归入合同的项目不能在这里选合同（下拉禁用），所以不带 contractId
      ...(form.contractId ? { contractId: form.contractId } : {}),
      // 不传 area：区域不在这里改，保持项目原区域（项目属于哪个区域由它所在的菜单决定）
      region: form.region.trim(),
      name: form.name.trim(),
      contractPrice: toCents(form.contractPrice),
      qxReceived: toCents(form.qxReceived),
      qxSubcontractFee: toCents(form.qxSubcontractFee),
      chenPei: toCents(form.chenPei),
      qxProfit: toCents(form.qxProfit),
      shPaid: form.shPaid,
      paidSubcontractor: form.paidSubcontractor,
      paidChenPei: form.paidChenPei,
      note: form.note.trim(),
      // 本次从否切到是（需要入账）的字段：各自带上自己选的账户 / 日期 / 往来单位（支付下家才有往来单位）
      ...(newlyPosted.value.length > 0
        ? {
            postings: Object.fromEntries(
              newlyPosted.value.map((k) => {
                const c = postingChoices[k]!;
                return [
                  FLAGS[k].kind,
                  { accountId: c.accountId, date: c.date, ...(k === 'paidSubcontractor' ? { counterpartyId: c.counterpartyId } : {}) }
                ];
              })
            )
          }
        : {})
    });
    fillForm(project.value);
    // 入账/回退会改变账户余额，刷新账户列表供下次选择
    accounts.value = await api.accounts.list();
    regionOptions.value = (await api.regions.list(project.value.area)).map((r) => r.name);
    const after = project.value.postedKinds;
    const posted = after.filter((k) => !before.includes(k));
    const reverted = before.filter((k) => !after.includes(k));
    const notes: string[] = [];
    if (posted.length) notes.push(`已入账 ${posted.length} 笔`);
    if (reverted.length) notes.push(`已回退 ${reverted.length} 笔`);
    if (adjustedCount) notes.push(`已调整 ${adjustedCount} 笔流水金额`);
    ElMessage.success(notes.length ? `已保存，${notes.join('，')}` : '已保存');
    visible.value = false;
    emit('saved');
  } catch (e) {
    ElMessage.error(errorMessage(e));
    if (isVersionConflict(e)) {
      // 别人已改过这个项目：当前表单基于过期数据，不能原样再提交（会再次冲突）。关闭弹窗并让列表刷新，用户重新打开即可基于最新数据编辑
      visible.value = false;
      emit('saved');
    }
  } finally {
    saving.value = false;
  }
}

/** 关闭前确认：有未保存的修改时提示（点遮罩/右上角叉/取消都会走这里） */
async function beforeClose(done: () => void) {
  if (dirty.value) {
    try {
      await ElMessageBox.confirm('有未保存的修改，确定放弃吗？', '提示', { type: 'warning', confirmButtonText: '放弃', cancelButtonText: '继续编辑' });
    } catch {
      return;
    }
  }
  done();
}
const cancel = () => beforeClose(() => (visible.value = false));

// ---------- 公式计算 ----------
const rates = ref<FormulaRates>(loadRates());
const formulaVisible = ref(false);

/** 按合同价和公式计算四个金额；已入账的字段也会按新值填入，保存时同步调整对应流水（会有二次确认） */
function calculate() {
  let price: number;
  try {
    if (!/^\d+(\.\d{1,2})?$/.test(form.contractPrice.trim())) throw new Error();
    price = toCents(form.contractPrice);
  } catch {
    ElMessage.warning('请先输入正确的合同价（非负，最多两位小数）');
    return;
  }
  const r = calcFromContractPrice(price, rates.value, project.value?.area);
  form.qxReceived = fromCents(r.qxReceived);
  // 安徽铁通只算企信实收，其余三项沿用原值（界面上也没有这三项）
  if (showFull.value) {
    form.qxSubcontractFee = fromCents(r.qxSubcontractFee);
    form.chenPei = fromCents(r.chenPei);
    form.qxProfit = fromCents(r.qxProfit);
  }
  if (adjustedPosted.value.length > 0) {
    ElMessage.warning(`已计算；${adjustedPosted.value.map((k) => FLAGS[k].label).join('、')}已入账，保存后会同步调整对应流水的金额`);
  } else {
    ElMessage.success('已按公式计算，请确认后保存');
  }
}
</script>

<template>
  <el-dialog
    v-model="visible"
    title="编辑项目"
    width="820px"
    draggable
    destroy-on-close
    align-center
    :close-on-click-modal="false"
    :before-close="beforeClose"
  >
    <div v-loading="loading" class="body">
      <el-form v-if="project" ref="formRef" :model="form" :rules="rules" label-width="160px" class="project-form" @submit.prevent>
        <el-form-item label="合同编号">
          <el-select
            v-model="form.contractId"
            class="short-input"
            filterable
            placeholder="（未归入合同）"
            :disabled="!project.contractId"
          >
            <el-option v-for="c in contractOptions" :key="c.id" :value="c.id" :label="c.contractNo" />
          </el-select>
        </el-form-item>
        <el-form-item :label="project.area === '安徽铁通' ? '批次（年份）' : '批次号'">
          <el-input class="short-input" :model-value="batchText" disabled />
        </el-form-item>
        <el-form-item label="地市" prop="region">
          <el-select
            v-model="form.region"
            class="short-input"
            filterable
            clearable
            placeholder="请选择地市（可在 设置 → 区域管理 中维护）"
          >
            <el-option v-for="r in regionChoices" :key="r" :value="r" :label="r" />
          </el-select>
        </el-form-item>
        <el-form-item label="项目名称" prop="name">
          <el-input v-model="form.name" class="name-input" type="textarea" :autosize="{ minRows: 1, maxRows: 4 }" maxlength="100" />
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
          <el-text v-if="isPosted('shPaid')" type="warning" size="small">
            已入账，修改金额会同步调整记账流水里对应那笔的金额，并留下修改记录
          </el-text>
        </el-form-item>
        <el-form-item v-if="showFull" label="企信支付下家" prop="qxSubcontractFee">
          <el-input v-model="form.qxSubcontractFee" class="money-input"><template #prepend>¥</template></el-input>
          <el-text v-if="isPosted('paidSubcontractor')" type="warning" size="small">
            已入账，修改金额会同步调整记账流水里对应那笔的金额，并留下修改记录
          </el-text>
        </el-form-item>
        <el-form-item v-if="showFull" label="陈沛" prop="chenPei">
          <el-input v-model="form.chenPei" class="money-input"><template #prepend>¥</template></el-input>
          <el-text v-if="isPosted('paidChenPei')" type="warning" size="small">
            已入账，修改金额会同步调整记账流水里对应那笔的金额，并留下修改记录
          </el-text>
        </el-form-item>
        <el-form-item v-if="showFull" label="企信利润" prop="qxProfit">
          <el-input v-model="form.qxProfit" class="money-input"><template #prepend>¥</template></el-input>
        </el-form-item>
        <el-form-item v-if="showPaidFlags" label="企信收到钱">
          <YesNoRadio v-model="form.shPaid" :confirm="(n) => confirmFlag('shPaid', n)" />
        </el-form-item>
        <el-form-item v-if="showPaidFlags && showFull" label="支付下家">
          <YesNoRadio v-model="form.paidSubcontractor" :confirm="(n) => confirmFlag('paidSubcontractor', n)" />
        </el-form-item>
        <el-form-item v-if="showPaidFlags && showFull" label="支付陈沛">
          <YesNoRadio v-model="form.paidChenPei" :confirm="(n) => confirmFlag('paidChenPei', n)" />
        </el-form-item>
        <el-form-item label="备注" prop="note">
          <el-input v-model="form.note" type="textarea" :rows="3" maxlength="500" show-word-limit />
        </el-form-item>
      </el-form>
    </div>
    <template #footer>
      <el-button @click="cancel">取消</el-button>
      <el-button type="primary" :loading="saving" :disabled="!project || !dirty" @click="save">确定</el-button>
    </template>

    <FormulaDialog v-model="formulaVisible" :rates="rates" :area="project?.area" @update:rates="(r) => (rates = r)" />
  </el-dialog>
</template>

<style scoped>
/* 表单较长时在弹窗内部滚动，页脚按钮始终可见 */
.body {
  max-height: 68vh;
  min-height: 120px;
  overflow-y: auto;
  padding-right: 8px;
}
/* 金额输入框：宽度约为原来的 1/3 */
.money-input {
  width: 240px;
}
/* 合同编号 / 批次号 / 地市：宽度约为原来的 1/3 */
.short-input {
  width: 240px;
}
/* 项目名称：右侧留出空白，不贴着弹窗右边 */
.name-input {
  width: calc(100% - 80px);
}
/* 标签单行显示，不因拥挤换行（label-width 已按最长的「企信支付下家」留足） */
.project-form :deep(.el-form-item__label) {
  white-space: nowrap;
}
</style>
