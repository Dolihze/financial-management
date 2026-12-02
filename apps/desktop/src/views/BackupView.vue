<script setup lang="ts">
/**
 * 设置 → 数据库备份（仅管理员）：查看服务器上的备份、一键请求立即备份、下载备份到本机、
 * 从服务器上的备份或本机上传的备份恢复。
 * 备份与恢复都由服务器上的 backup 容器完成。恢复是「换库」而不是覆盖：先自动给当前数据做还原点备份，
 * 旧数据保留在服务器上，失败自动回滚（见 deploy/backup/restore_worker.sh 与 docs/deploy-single-server.md）。
 */
import { ElMessage, ElMessageBox } from 'element-plus';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { api, type BackupFile, type BackupStatus, type RestoreStatus } from '@/api';
import { errorMessage } from '@/utils/format';

const status = ref<BackupStatus>({ enabled: true, files: [] });
const loading = ref(false);
/** 已点击「立即备份」、正在等新文件出现 */
const waiting = ref(false);
/** 正在下载的文件名：期间禁用对应按钮，避免大文件重复点击 */
const downloading = ref(new Set<string>());

const KIND_LABELS: Record<BackupFile['kind'], string> = { database: '数据库', attachments: '附件' };

const latestDb = computed(() => status.value.files.find((f) => f.kind === 'database'));

async function load(silent = false) {
  if (!silent) loading.value = true;
  try {
    status.value = await api.backups.list();
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    loading.value = false;
  }
}

let pollTimer: ReturnType<typeof setInterval> | undefined;
function stopPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = undefined;
  waiting.value = false;
}

/**
 * 请求备份后每 3 秒刷新一次列表，出现比请求时更新的数据库备份就算完成；最多等 3 分钟
 * （备份是服务器上异步完成的，数据量大时需要一会儿）。
 */
async function runBackup() {
  const before = latestDb.value?.name ?? '';
  try {
    await api.backups.run();
  } catch (e) {
    ElMessage.error(errorMessage(e));
    return;
  }
  ElMessage.success('已通知服务器开始备份，完成后会出现在下面的列表里');
  waiting.value = true;
  const startedAt = Date.now();
  pollTimer = setInterval(async () => {
    await load(true);
    const now = latestDb.value?.name ?? '';
    if (now && now !== before) {
      stopPolling();
      ElMessage.success('备份完成');
    } else if (Date.now() - startedAt > 180_000) {
      stopPolling();
      ElMessage.warning('等待较久仍未看到新备份，请稍后点「刷新」，或到服务器上查看 backup 容器日志');
    }
  }, 3000);
}

async function download(f: BackupFile) {
  downloading.value = new Set(downloading.value).add(f.name);
  try {
    const saved = await api.backups.download(f.name);
    if (saved) ElMessage.success('已下载');
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    const next = new Set(downloading.value);
    next.delete(f.name);
    downloading.value = next;
  }
}

// ---------------------------------------------------------------- 恢复
const PHASE_TEXT: Record<string, string> = {
  queued: '排队中，等待服务器开始',
  validating: '正在校验备份文件',
  snapshotting: '正在为当前数据做还原点备份',
  restoring: '正在把备份恢复到临时新库',
  verifying: '正在核对恢复出来的数据',
  swapping: '正在切换到恢复后的数据（期间页面可能短暂无法访问）',
  done: '恢复完成',
  failed: '恢复失败'
};
const restoreInfo = ref<RestoreStatus | null>(null);
/** 本页面是否亲自发起了一次恢复：只有发起后才在结束时弹结果，避免刚打开页面就看到「上一次的结果」被当成这次的 */
const restoring = ref(false);
const uploading = ref(false);
let restoreTimer: ReturnType<typeof setInterval> | undefined;

function stopRestorePolling() {
  if (restoreTimer) clearInterval(restoreTimer);
  restoreTimer = undefined;
}

async function loadRestoreStatus(): Promise<RestoreStatus | null> {
  try {
    restoreInfo.value = await api.backups.restoreStatus();
  } catch {
    // 换库的瞬间后端会短暂连不上 / 返回 500，这是预期的：保留上一次状态，下一次轮询再试
  }
  return restoreInfo.value;
}

/** 发起恢复后每 3 秒轮询进度，直到进入终态；最多等 10 分钟 */
function watchRestore() {
  restoring.value = true;
  stopRestorePolling();
  const startedAt = Date.now();
  restoreTimer = setInterval(async () => {
    const st = await loadRestoreStatus();
    if (st?.last?.phase === 'done') {
      stopRestorePolling();
      restoring.value = false;
      await ElMessageBox.alert(
        '数据已恢复到所选备份的状态。恢复前的数据没有丢：已自动生成一份还原点备份（在下面的列表里），旧数据库也保留在服务器上。\n\n登录状态来自备份，如果页面提示登录过期，请用备份时的账号密码重新登录。',
        '恢复完成',
        { type: 'success', confirmButtonText: '刷新页面', customClass: 'restore-result', callback: () => location.reload() }
      );
    } else if (st?.last?.phase === 'failed') {
      stopRestorePolling();
      restoring.value = false;
      await load(true);
      await ElMessageBox.alert(`${st.last.message}\n\n当前数据没有被改动（或已自动回滚）。`, '恢复失败', { type: 'error', confirmButtonText: '知道了', customClass: 'restore-result' });
    } else if (Date.now() - startedAt > 600_000) {
      stopRestorePolling();
      restoring.value = false;
      ElMessage.warning('等待较久仍没有结果，请稍后点「刷新」，或到服务器上查看 backup 容器日志');
    }
  }, 3000);
}

/** 二次确认：说清楚后果，并要求输入确认词。用户取消或输入不对都不会发起 */
async function confirmAndRestore(source: 'existing' | 'upload', file: string, label: string) {
  const text = restoreInfo.value?.confirmText ?? '恢复数据';
  try {
    await ElMessageBox.prompt(
      `将把系统数据恢复到「${label}」时的状态。\n\n` +
        '· 恢复期间页面会短暂无法访问（约几十秒）。\n' +
        '· 恢复前会自动把现在的数据做一份还原点备份，旧数据库也会保留，可以撤销。\n' +
        '· 备份之后新录入的数据会从系统里消失（仍保存在还原点里）。\n' +
        '· 恢复后用户账号、密码、登录状态都以备份为准，当前登录可能失效，需要重新登录。\n\n' +
        `请输入「${text}」确认：`,
      '确认恢复',
      { type: 'warning', confirmButtonText: '开始恢复', cancelButtonText: '取消', inputPlaceholder: text, inputValidator: (v) => v === text || `请原样输入「${text}」`, customClass: 'restore-confirm' }
    );
  } catch {
    return; // 用户取消
  }
  try {
    await api.backups.restore({ source, file, confirm: text });
  } catch (e) {
    ElMessage.error(errorMessage(e));
    return;
  }
  ElMessage.success('已通知服务器开始恢复');
  await loadRestoreStatus();
  watchRestore();
}

function restoreExisting(f: BackupFile) {
  void confirmAndRestore('existing', f.name, when(f.createdAt));
}

/** 选择本机备份文件上传：先在浏览器里做基本检查（扩展名、大小），服务器还会校验文件头 */
const fileInput = ref<HTMLInputElement | null>(null);
function pickFile() {
  fileInput.value?.click();
}
async function onFilePicked(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = ''; // 允许重复选择同一个文件
  if (!file) return;
  if (!/\.dump$/i.test(file.name)) {
    ElMessage.error('请选择从「数据库备份」页面下载的 .dump 文件（fm-xxxx.dump）');
    return;
  }
  const max = restoreInfo.value?.maxUploadBytes ?? 200 * 1024 * 1024;
  if (file.size > max) {
    ElMessage.error(`文件太大（${sizeText(file.size)}），页面最多上传 ${sizeText(max)}。更大的备份请在服务器上用命令恢复，见部署手册`);
    return;
  }
  uploading.value = true;
  try {
    const { uploadId } = await api.backups.uploadForRestore(file);
    uploading.value = false;
    await confirmAndRestore('upload', uploadId, `你上传的文件「${file.name}」`);
  } catch (e) {
    ElMessage.error(errorMessage(e));
  } finally {
    uploading.value = false;
  }
}

const when = (iso: string) => iso.slice(0, 19).replace('T', ' ');
function sizeText(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

onMounted(async () => {
  await load();
  const st = await loadRestoreStatus();
  // 打开页面时服务器上正好有恢复在进行（别人发起的，或刷新了页面）：接着显示进度
  if (st?.running) watchRestore();
});
onBeforeUnmount(() => {
  stopPolling();
  stopRestorePolling();
});
</script>

<template>
  <div v-loading="loading">
    <el-alert v-if="!status.enabled" type="info" show-icon :closable="false" title="服务器没有启用备份功能" style="margin-bottom: 12px">
      当前部署没有配置备份目录（FM_BACKUP_DIR），这里不会显示备份。单机部署请按《单台云服务器部署手册》使用 docker-compose.prod.yml；
      使用云数据库（RDS）时，请在云控制台管理备份。
    </el-alert>

    <template v-else>
      <el-alert type="warning" show-icon :closable="false" style="margin-bottom: 12px">
        服务器每天自动备份一次，只保留最近一段时间的备份（默认 14 天）；附件备份只在附件存放在服务器本机（未使用 OSS）时才有。数据库备份与同一时间点的附件备份成对使用。
      </el-alert>

      <!-- 恢复进行中：醒目的进度提示，期间禁用其他会改数据的操作 -->
      <el-alert v-if="restoring || restoreInfo?.running" type="warning" show-icon :closable="false" style="margin-bottom: 12px" title="正在恢复数据，请不要关闭页面">
        {{ restoreInfo?.last && !['done', 'failed'].includes(restoreInfo.last.phase) ? PHASE_TEXT[restoreInfo.last.phase] : PHASE_TEXT.queued }}。
        切换数据时页面会有几十秒无法访问，这是正常的，会自动恢复。
      </el-alert>

      <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 12px">
        <el-button type="primary" size="large" icon="DocumentAdd" style="height: 40px" :loading="waiting" :disabled="restoring || restoreInfo?.running" @click="runBackup">
          {{ waiting ? '备份中…' : '立即备份' }}
        </el-button>
        <el-button size="large" icon="Upload" style="height: 40px" :loading="uploading" :disabled="restoring || restoreInfo?.running" @click="pickFile">
          上传备份并恢复
        </el-button>
        <input ref="fileInput" type="file" accept=".dump" style="display: none" @change="onFilePicked" />
        <span v-if="latestDb" style="color: var(--el-text-color-secondary)">最近一次数据库备份：{{ when(latestDb.createdAt) }}（{{ sizeText(latestDb.size) }}）</span>
        <span v-else style="color: var(--el-color-warning)">还没有备份文件</span>
        <el-button size="large" icon="Refresh" style="margin-left: auto; height: 40px" @click="load()">刷新</el-button>
      </div>

      <el-table :data="status.files" border>
        <el-table-column label="备份时间" width="230"><template #default="{ row }">{{ when(row.createdAt) }}</template></el-table-column>
        <el-table-column label="类型" width="100">
          <template #default="{ row }">
            <el-tag :type="row.kind === 'database' ? 'primary' : 'info'" size="small">{{ KIND_LABELS[row.kind as BackupFile['kind']] }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="文件名" min-width="300" prop="name" />
        <el-table-column label="大小" width="120"><template #default="{ row }">{{ sizeText(row.size) }}</template></el-table-column>
        <el-table-column label="操作" width="140">
          <template #default="{ row }">
            <el-button link type="primary" :loading="downloading.has(row.name)" @click="download(row)">下载</el-button>
            <!-- 只有数据库备份能恢复；附件备份与数据库备份成对，恢复附件目前在服务器上操作（见部署手册） -->
            <el-button v-if="row.kind === 'database'" link type="danger" :disabled="restoring || restoreInfo?.running" @click="restoreExisting(row)">恢复</el-button>
          </template>
        </el-table-column>
        <template #empty><span>暂无备份文件</span></template>
      </el-table>
    </template>
  </div>
</template>
