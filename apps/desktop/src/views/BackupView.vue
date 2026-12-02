<script setup lang="ts">
/**
 * 设置 → 数据库备份（仅管理员）：查看服务器上的备份、一键请求立即备份、下载备份到本机。
 * 备份由服务器上的 backup 容器产生（每天自动一次 + 这里点「立即备份」），本页面不做恢复：
 * 恢复会替换整个数据库，必须在服务器上按手册（docs/deploy-single-server.md）操作。
 */
import { ElMessage } from 'element-plus';
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { api, type BackupFile, type BackupStatus } from '@/api';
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

const when = (iso: string) => iso.slice(0, 19).replace('T', ' ');
function sizeText(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

onMounted(() => load());
onBeforeUnmount(stopPolling);
</script>

<template>
  <div v-loading="loading">
    <el-alert v-if="!status.enabled" type="info" show-icon :closable="false" title="服务器没有启用备份功能" style="margin-bottom: 12px">
      当前部署没有配置备份目录（FM_BACKUP_DIR），这里不会显示备份。单机部署请按《单台云服务器部署手册》使用 docker-compose.prod.yml；
      使用云数据库（RDS）时，请在云控制台管理备份。
    </el-alert>

    <template v-else>
      <el-alert type="warning" show-icon :closable="false" style="margin-bottom: 12px" title="备份包含全部财务数据，请妥善保管">
        下载的文件请放在安全的位置，不要通过聊天软件或邮箱随意传递。本页面只负责备份和下载，不能直接恢复；需要恢复数据时请联系运维，按部署手册在服务器上操作。
      </el-alert>

      <div style="display: flex; align-items: center; gap: 12px; margin-bottom: 12px">
        <el-button type="primary" size="large" icon="DocumentAdd" style="height: 40px" :loading="waiting" @click="runBackup">
          {{ waiting ? '备份中…' : '立即备份' }}
        </el-button>
        <span v-if="latestDb" style="color: var(--el-text-color-secondary)">最近一次数据库备份：{{ when(latestDb.createdAt) }}（{{ sizeText(latestDb.size) }}）</span>
        <span v-else style="color: var(--el-color-warning)">还没有备份文件</span>
        <el-button size="large" icon="Refresh" style="margin-left: auto; height: 40px" @click="load()">刷新</el-button>
      </div>

      <el-table :data="status.files" border>
        <el-table-column label="备份时间" width="200"><template #default="{ row }">{{ when(row.createdAt) }}</template></el-table-column>
        <el-table-column label="类型" width="100">
          <template #default="{ row }">
            <el-tag :type="row.kind === 'database' ? 'primary' : 'info'" size="small">{{ KIND_LABELS[row.kind as BackupFile['kind']] }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="文件名" min-width="300" prop="name" />
        <el-table-column label="大小" width="120"><template #default="{ row }">{{ sizeText(row.size) }}</template></el-table-column>
        <el-table-column label="操作" width="100">
          <template #default="{ row }">
            <el-button link type="primary" :loading="downloading.has(row.name)" @click="download(row)">下载</el-button>
          </template>
        </el-table-column>
        <template #empty><span>暂无备份文件</span></template>
      </el-table>
      <div style="margin-top: 8px; color: var(--el-text-color-secondary); font-size: 12px">
        服务器每天自动备份一次，只保留最近一段时间的备份（默认 14 天）；附件备份只在附件存放在服务器本机（未使用 OSS）时才有。数据库备份与同一时间点的附件备份成对使用。
      </div>
    </template>
  </div>
</template>
