<script setup lang="ts">
import { ElMessage } from 'element-plus';
import { computed, reactive, watch } from 'vue';
import { fromCents, toCents } from '@/utils/format';
import type { ProjectArea } from '@fm/shared';
import {
  CHEN_PEI_RATE, DEFAULT_RATES, parseRate, qxReceivedRateOf, rateToText, saveRates, SUBCONTRACT_MODES, usesSubcontractFields,
  type FormulaRates, type SubcontractMode
} from '@/utils/projectFormula';

/**
 * 公式维护弹窗：维护「企信支付下家」的计算方法（固定费率 / 自定义金额）。
 * 企信实收、陈沛的费率固定；保存后写入 localStorage（与编辑项目、未结算项目页共用同一份设置），并通过 update:rates 通知父组件。
 * 安徽铁通（area）只有「企信实收 = 合同价 × 0.85」一行，仅展示、不可修改（没有保存 / 恢复默认）；area 缺省按甘肃电信。
 */
const props = withDefaults(defineProps<{ modelValue: boolean; rates: FormulaRates; area?: ProjectArea }>(), { area: '甘肃电信' });
const emit = defineEmits<{ (e: 'update:modelValue', v: boolean): void; (e: 'update:rates', v: FormulaRates): void }>();
const visible = computed({ get: () => props.modelValue, set: (v) => emit('update:modelValue', v) });

const rateForm = reactive<{ mode: SubcontractMode; rate: string; custom: string }>({ mode: 'rate', rate: '', custom: '' });
const fullFormula = computed(() => usesSubcontractFields(props.area));
const qxReceivedRateText = computed(() => rateToText(qxReceivedRateOf(props.area)));
const chenPeiRateText = rateToText(CHEN_PEI_RATE);

function fill(r: FormulaRates) {
  rateForm.mode = r.subcontractMode;
  rateForm.rate = rateToText(r.subcontractRate);
  rateForm.custom = fromCents(r.subcontractCustom);
}
// 每次打开都从当前生效的费率重新填充，避免带着上次未保存的残留
watch(
  () => props.modelValue,
  (open) => {
    if (open) fill(props.rates);
  },
  { immediate: true }
);

function save() {
  const rate = parseRate(rateForm.rate);
  if (rate === null) {
    ElMessage.warning('费率请输入 0~1 之间的数，最多 4 位小数');
    return;
  }
  if (!/^\d+(\.\d{1,2})?$/.test(rateForm.custom.trim())) {
    ElMessage.warning('自定义分包费请输入非负金额，最多两位小数');
    return;
  }
  const next: FormulaRates = { subcontractMode: rateForm.mode, subcontractRate: rate, subcontractCustom: toCents(rateForm.custom.trim()) };
  saveRates(next);
  emit('update:rates', next);
  visible.value = false;
  ElMessage.success('公式已保存');
}
</script>

<template>
  <el-dialog v-model="visible" title="公式维护" width="620px" append-to-body draggable destroy-on-close align-center>
    <el-form label-width="175px" @submit.prevent>
      <el-form-item label="企信实收">
        <span>= 合同价 × {{ qxReceivedRateText }}</span>
      </el-form-item>
      <el-form-item v-if="fullFormula" label="分包费计算方法">
        <el-select v-model="rateForm.mode" style="width: 180px">
          <el-option v-for="m in SUBCONTRACT_MODES" :key="m.value" :label="m.label" :value="m.value" />
        </el-select>
      </el-form-item>
      <el-form-item v-if="fullFormula" label="企信支付下家">
        <template v-if="rateForm.mode === 'rate'">
          <span>= 企信实收 ×&nbsp;</span>
          <el-input v-model="rateForm.rate" style="width: 130px" placeholder="0.75" />
        </template>
        <el-input v-else v-model="rateForm.custom" style="width: 220px" placeholder="0.00"><template #prepend>¥</template></el-input>
      </el-form-item>
      <el-form-item v-if="fullFormula" label="陈沛">
        <span>= 企信实收 × {{ chenPeiRateText }}</span>
      </el-form-item>
      <el-form-item v-if="fullFormula" label="企信利润">
        <span>= 企信实收 − 企信支付下家 − 陈沛</span>
      </el-form-item>
    </el-form>
    <template #footer>
      <template v-if="fullFormula">
        <el-button @click="fill(DEFAULT_RATES)">恢复默认</el-button>
        <el-button @click="visible = false">取消</el-button>
        <el-button type="primary" @click="save">保存</el-button>
      </template>
      <el-button v-else @click="visible = false">关闭</el-button>
    </template>
  </el-dialog>
</template>
