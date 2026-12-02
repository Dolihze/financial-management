# 单台云服务器部署手册（数据库装在同一台机器）

适用：公司内部少量用户，一台阿里云 ECS（Ubuntu 22.04，建议 2 核 4G，最低 2 核 2G + 虚拟内存）跑全部服务。
上线前先读「风险」一节。**本手册的命令已在阿里云杭州 ECS（Ubuntu 22.04）上实测过。**

## 一、架构

```
浏览器 / 桌面端 ──HTTP(S)──> web 容器（Nginx，:80）──> server 容器（后端）──> postgres 容器（数据库）
                                                                             backup 容器（每天备份）
```

- 对外只开放 **80（以及将来的 443）**。数据库和后端不对公网开放。
- 数据保存在 Docker 数据卷：`pgdata`（数据库）、`backups`（备份文件）、`attachments`（附件）。重启、重新部署都不会丢。
- 附件：没配置 OSS 时存在 `attachments` 数据卷里，备份容器会把它一并打包。多机部署或想更稳妥时再改用 OSS（见「附件」一节）。
- 本手册约定：代码放在服务器的 **`/opt/fm`**，以下命令都在这个目录执行。

## 二、风险（务必知道）

1. 数据库与程序在同一台机器：**服务器坏了 / 硬盘坏了 / 被误删，数据一起没**。
2. 备份默认只存在**同一台服务器**的 `backups` 卷里，这挡不住服务器整体故障。必须定期把备份拷到别处（见「异地备份」）。
3. HTTP（无域名、无证书）阶段，账号密码和数据在网络上不加密，**不要放真实财务数据**。

## 三、购买服务器

- 阿里云 ECS，**地域选离使用者近的**（买后不能改；选杭州则与同地域 OSS 内网互通免流量费）。
- 镜像选 **Ubuntu 22.04 64 位**（不要 Alibaba Cloud Linux，不要云市场的宝塔镜像）。
- 规格：2 核 4G 较稳；2 核 2G 能跑，但必须按下面加虚拟内存。系统盘建议 ≥ 60G（可在线扩容，不能缩小）。
- 带宽 3~5 Mbps 够内部使用。自动续费按需，别忘了到期时间。
- 登录凭证：自定义密码或密钥对均可（见下一节登录方式）。
- 安全组：**只放行 22（SSH）和 80（HTTP）**，将来加 443。**不要**放行 5432、17890，不要「全部放行」。如果安全组里有历史遗留的 8080、3389（RDP）规则，删除。

## 四、首次部署（逐步照做）

### 1. 登录服务器

**推荐：阿里云网页 Workbench**（不用本机装任何东西）。ECS 控制台 → 实例 → 「远程连接」→ Workbench → 用户名 `root`，连接方式「免密连接」或「终端连接」（输入 root 密码）→ 登录。

> 如果在自己电脑用 `ssh root@公网IP` 报 `Permission denied (publickey)`：服务器只允许密钥登录（购买时选了密钥对或没设密码）。不必折腾，直接用 Workbench 做完全部部署。需要本机 SSH 密码登录时再按「附录：开启 SSH 密码登录」处理。

### 2. 加虚拟内存（内存 ≤ 2G 必做，4G 也建议）

```bash
fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile && echo '/swapfile none swap sw 0 0' >> /etc/fstab && free -h
```

输出里 `Swap` 一行显示 `2.0Gi` 即成功。

### 3. 安装 Docker（国内必须用阿里云镜像源）

> 不要用 `curl -fsSL https://get.docker.com | sh`：国内服务器访问该地址会 `Connection reset by peer`。

按顺序逐条执行，每条跑完再执行下一条：

```bash
apt-get update && apt-get install -y ca-certificates curl gnupg
```

```bash
install -m 0755 -d /etc/apt/keyrings && curl -fsSL https://mirrors.aliyun.com/docker-ce/linux/ubuntu/gpg | gpg --dearmor -o /etc/apt/keyrings/docker.gpg && chmod a+r /etc/apt/keyrings/docker.gpg && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://mirrors.aliyun.com/docker-ce/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" > /etc/apt/sources.list.d/docker.list
```

```bash
apt-get update && apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
```

```bash
docker --version && docker compose version     # compose 需要 v2.24 或更高（编排文件用到了 !override / !reset）
```

### 4. 配置 Docker 镜像加速器（国内必须，否则构建时拉不动基础镜像）

阿里云控制台 → 搜索「容器镜像服务 ACR」→ 左侧「镜像工具 → 镜像加速器」，复制你账号专属的加速地址（形如 `https://xxxxxx.mirror.aliyuncs.com`），然后在服务器上执行（把地址换成你的）：

```bash
mkdir -p /etc/docker && cat > /etc/docker/daemon.json <<'EOF'
{
  "registry-mirrors": ["https://你的专属地址.mirror.aliyuncs.com"]
}
EOF
systemctl daemon-reload && systemctl restart docker && docker info | grep -A1 'Registry Mirrors'
```

最后一行能看到你的加速地址即成功。

### 5. 获取代码

```bash
apt-get install -y git && git clone https://github.com/Dolihze/financial-management.git /opt/fm && cd /opt/fm
```

> 仓库是公开的才能这样拉。私有仓库需要配置访问凭证（GitHub 不再支持密码，需 Personal Access Token 或部署密钥），或者在自己电脑执行 `git archive --format=tar.gz -o fm.tar.gz HEAD`，用 Workbench 的文件管理上传到服务器后 `mkdir -p /opt/fm && tar -xzf fm.tar.gz -C /opt/fm`。
> 国内访问 GitHub 偶尔不稳定，失败了重试或改用上面的上传方式。

### 6. 填写配置

```bash
cd /opt/fm && cp .env.example .env && chmod 600 .env
```

生成三个随机值（**复制保存到你自己的记事本里，不要发给任何人**，管理员密码就是登录密码）：

```bash
echo "FM_PG_PASSWORD=$(openssl rand -hex 16)"; echo "FM_JWT_SECRET=$(openssl rand -hex 32)"; echo "FM_BOOTSTRAP_ADMIN_PASSWORD=Fm$(openssl rand -hex 6)A!"
```

编辑 `.env`（`nano` 里 `Ctrl+O` 回车保存，`Ctrl+X` 退出）：

```bash
nano /opt/fm/.env
```

按下面填写，等号两边不要空格、不要引号：

```
FM_PG_PASSWORD=<上面生成的第一个值>
FM_JWT_SECRET=<上面生成的第二个值>
FM_BOOTSTRAP_ADMIN_USER=admin
FM_BOOTSTRAP_ADMIN_PASSWORD=<上面生成的第三个值>
FM_COOKIE_SECURE=0       # 现在是 HTTP 访问必须为 0；配好 HTTPS 后改为 1，否则登录后会掉线
```

**重要：`FM_OSS_*` 四个变量必须保持注释（行首有 `#`）。** 只要出现其中任何一个，后端就认为要用 OSS，要求四项填全，否则直接拒绝启动（日志里会看到「对象存储配置不完整」）。新版 `.env.example` 已默认注释；如果你的 `.env` 来自旧版本，执行：

```bash
sed -i 's/^\(FM_OSS_[A-Z_]*=\)/# \1/' /opt/fm/.env && grep -n 'FM_OSS' /opt/fm/.env
```

输出的每一行都应以 `#` 开头。`DATABASE_URL` 不用管，单机编排会自动指向容器内的数据库。

检查哪些项已填（值会被隐藏，可以截图发给别人求助）：

```bash
grep -E '^(FM_PG_PASSWORD|FM_JWT_SECRET|FM_BOOTSTRAP_ADMIN_PASSWORD|FM_BOOTSTRAP_ADMIN_USER|FM_COOKIE_SECURE)=' /opt/fm/.env | sed 's/=.\{6\}.*/=******（已填写）/'
```

### 7. 启动

先检查编排文件（不会启动任何东西）：

```bash
cd /opt/fm && docker compose -f docker-compose.yml -f docker-compose.prod.yml config --quiet && echo "编排文件检查通过"
```

启动（首次构建 2 核 2G 的机器需要 5~15 分钟，屏幕滚动很多内容是正常的，不要关窗口）：

```bash
cd /opt/fm && docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

检查状态，应看到 `postgres`、`server`、`web`、`backup` 四个都是 `running` / `healthy`（`server` 刚启动可能先是 `starting`，等 30 秒再查）：

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml ps
```

> 以后所有 compose 命令都要带 `-f docker-compose.yml -f docker-compose.prod.yml`。
> 嫌长可以每次登录后执行 `cd /opt/fm && export COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml`，之后直接用 `docker compose ...`；或定义别名 `alias dc='docker compose -f docker-compose.yml -f docker-compose.prod.yml'`（后文 `dc` 即指它）。

### 8. 访问与首次登录

- 浏览器打开 `http://服务器公网IP`，用户名 `admin`，密码是 `FM_BOOTSTRAP_ADMIN_PASSWORD` 的值。忘了可执行 `grep '^FM_BOOTSTRAP_ADMIN_PASSWORD=' /opt/fm/.env` 查看。
- 登录后在「用户」里创建日常使用的账号；管理员账号只做管理。创建后可以把 `.env` 里的 `FM_BOOTSTRAP_ADMIN_PASSWORD` 删掉。
- 连续输错密码 5 次会锁定 15 分钟。

## 五、自动备份

`backup` 容器启动后会**先等后端建好业务表再备份一次**，之后**每天北京时间凌晨 3 点**（UTC 19 点，`FM_BACKUP_HOUR_UTC` 可改）备份，保留 `FM_BACKUP_KEEP_DAYS`（默认 14）天。数据库备份和附件备份（未使用 OSS 时）成对产生。

### 在网页上备份和下载（管理员）

登录后进入 **设置 → 数据库备份**（仅管理员可见）：

- **立即备份**：点一下，服务器上的 `backup` 容器几秒内开始备份，完成后自动出现在列表里（页面会自动刷新）。
- **下载**：每个备份文件右侧的「下载」按钮，保存到你自己的电脑。这就是最简单的**异地备份**：建议每周至少下载一次最新的「数据库」备份（附件备份在使用服务器本机存储时也一并下载）。
- 页面只负责备份和下载，**不提供恢复**：恢复会替换整个数据库，误点代价太大，所以恢复仍按下面「六、恢复」在服务器上操作。
- 每次「请求立即备份」和「下载」都会记入「设置 → 操作日志」（对象：数据库备份）。
- 这个功能依赖 `docker-compose.prod.yml` 给 `server` 容器挂载的备份卷和 `FM_BACKUP_DIR`；页面提示「服务器没有启用备份功能」说明没有用这个编排启动。

> **从旧版本升级时**：`backup_loop.sh` 与编排文件都变了，更新后请执行 `git pull && dc up -d --build --force-recreate backup server`（见「七、更新代码到服务器」），备份容器重启时会自动给请求目录开放写权限。

```bash
# 查看是否成功：应看到「备份成功」；失败会看到「备份失败」
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs --tail 50 backup

# 列出备份文件：每次有 fm-<时间>.dump 与 .dump.sha256（有附件时还有 fm-attachments-<时间>.tar.gz）
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec backup ls -lh /backups

# 立刻手动备份一次
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec backup /bin/sh /scripts/pg_backup.sh
```

### 异地备份（强烈建议，每周至少一次）

备份只在这台服务器上不算备份。可选做法（按易用程度）：

**做法 0（最简单）：在网页「设置 → 数据库备份」里点「下载」**，见上一小节。下面的做法 A/B/C 在页面不可用或想自动化时再用。

**做法 A：用 Workbench 文件管理下载（不需要本机 SSH）。**
先在服务器上把备份卷复制到普通目录：

```bash
mkdir -p /root/fm-backups-out && docker run --rm -v fm_backups:/b -v /root/fm-backups-out:/out alpine sh -c 'cp -a /b/. /out/' && ls -lh /root/fm-backups-out
```

卷名是 `<项目目录名>_backups`，本手册在 `/opt/fm` 下 compose 项目名为 `fm`，卷名即 `fm_backups`；不确定用 `docker volume ls` 确认。然后在 Workbench 左侧「文件管理」找到 `/root/fm-backups-out`，下载最新的 `.dump`、`.dump.sha256`（和附件包）到自己电脑。

**做法 B：本机 SSH/SCP**（需要服务器已允许你本机登录，见附录）：

```powershell
ssh root@服务器IP "mkdir -p /root/fm-backups-out && docker run --rm -v fm_backups:/b -v /root/fm-backups-out:/out alpine sh -c 'cp -a /b/. /out/'"
scp -r root@服务器IP:/root/fm-backups-out ./fm-backups
```

**做法 C：传到阿里云 OSS 的另一个桶**（用 `ossutil` 配合 cron，适合长期使用）。

## 六、恢复

**永远恢复到新库，验证后再切换，不要直接覆盖正在使用的库。**

```bash
alias dc='docker compose -f docker-compose.yml -f docker-compose.prod.yml'

# 1) 选一个备份文件
dc exec backup ls -lh /backups

# 2) 新建空库
dc exec postgres psql -U fm -d postgres -c "CREATE DATABASE fm_restore"

# 3) 恢复到新库（备份容器里有 pg_restore.sh；host 是 postgres）
dc exec -e TARGET_DATABASE_URL="postgres://fm:你的FM_PG_PASSWORD@postgres:5432/fm_restore" backup \
  /bin/sh /scripts/pg_restore.sh /backups/fm-XXXXXXXXTXXXXXXZ.dump
```

核对行数无误后，把 `docker-compose.prod.yml` 里 `server` 和 `backup` 的 `DATABASE_URL` 末尾库名 `fm` 改成 `fm_restore`，重启（`dc up -d`）。

如果备份文件是从自己电脑传回服务器的，先放进 `backups` 卷（`docker cp 文件 fm-backup-1:/backups/`，同时拷 `.sha256`）。

更多说明见 `docs/backup-restore.md`（其中 RDS 相关内容在单机方案下不适用）。

## 七、更新代码到服务器

代码改完后，分三步：**自己电脑推送 → 服务器拉取 → 重新构建启动**。数据库、备份、附件都在数据卷里，更新不会丢。

### 1. 在自己电脑上推送

```powershell
cd E:\workspace\financial-management
npm test                      # 建议每次都跑，确认没改坏再上线
git add -A
git commit -m "描述你改了什么"
git push origin main
```

### 2. 在服务器上更新（改动较大或涉及数据库结构时，先手动备份）

```bash
cd /opt/fm
# 可选但建议：更新前先备份一次，看到「备份成功」再继续
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec backup /bin/sh /scripts/pg_backup.sh

git pull && docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

构建 2~10 分钟，只重建有变化的部分。重建完成时后端和网页容器会被替换，**大约 10~30 秒打不开页面**，建议在大家不用系统时更新。

### 3. 检查

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml ps
```

四个容器都是 `running` / `healthy` 即成功。浏览器按 `Ctrl+F5` 强制刷新，避开缓存。

### 不同改动的区别

| 你改了什么 | 说明 |
|---|---|
| 前端页面、后端接口 | 就是上面的命令 |
| 数据库结构（新增迁移） | 同一条命令，后端启动时自动升级库；迁移只追加不回退，所以**更新前务必先备份** |
| 只改了备份脚本 | 可用更快的 `git pull && dc up -d --force-recreate backup` |
| 改了 `.env.example` 加了新变量 | **不会**自动改服务器上的 `.env`，需要手动 `nano /opt/fm/.env` 补上，再 `dc up -d` |
| 改了 `docker-compose.prod.yml` | 同一条命令，受影响的容器会自动重建 |

### 更新后出问题：回退

```bash
cd /opt/fm && git log --oneline -5          # 找到上一个正常版本的编号，例如 e12c96e
git checkout e12c96e && docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

这只回退代码。如果新版本已经升级了数据库结构，旧代码遇到新结构的库会**拒绝启动**并提示（不会改库里的数据），这时需要用更新前的备份把库恢复回来（见「六、恢复」）。排查完后用 `git checkout main && git pull` 回到最新代码。

## 八、日常维护

先进入目录：`cd /opt/fm`。

| 要做的事 | 命令 |
|---|---|
| 更新程序 | 见上一节「更新代码到服务器」 |
| 只更新备份脚本 | `git pull && dc up -d --force-recreate backup`（脚本是只读挂载，无需重建镜像） |
| 看运行状态 | `dc ps` |
| 看后端日志 | `dc logs --tail 50 server`（实时：`dc logs -f server`） |
| 看备份日志 | `dc logs --tail 50 backup` |
| 重启全部 | `dc restart` |
| 查看磁盘 | `df -h`、`docker system df` |
| 清理旧镜像 | `docker image prune -f`（**不要**加 `--volumes`，会删数据卷） |

（`dc` 是别名，见「启动」一节；未定义时把 `dc` 换成完整的 `docker compose -f docker-compose.yml -f docker-compose.prod.yml`。）

**绝对不要执行** `docker compose down -v` 或 `docker volume rm ...pgdata`，这会删除全部数据。普通的 `down`（不带 `-v`）是安全的。

## 九、常见问题

| 现象 | 原因与处理 |
|---|---|
| `ssh` 报 `Permission denied (publickey)` | 服务器只认密钥。用阿里云 Workbench 登录即可，或见附录 |
| 装 Docker 报 `Connection reset by peer ... get.docker.com` | 国内访问被中断，用「安装 Docker」一节的阿里云镜像源 |
| 构建时拉取基础镜像超时 | 没配镜像加速器，见「配置 Docker 镜像加速器」 |
| `service "backup" depends on undefined service "postgres"` | 旧版 `docker-compose.prod.yml` 的缺陷，`git pull` 更新后重试 |
| `server` 不健康，日志里有「对象存储配置不完整」 | `.env` 里有未注释的 `FM_OSS_*`，见「填写配置」一节的 `sed` 命令 |
| 备份日志「校验失败：备份里没有找到表 app_user」 | 数据库里还没有业务表（后端没有成功启动过）。先修好 `server`，再手动备份一次 |
| 页面一直转圈 / 打不开 | 安全组没放行 80；或 `dc ps` 里 `web` 没起来（`server` 不健康时 `web` 不启动） |
| 登录后立刻掉线 | `.env` 的 `FM_COOKIE_SECURE` 必须与访问协议匹配：HTTP 用 0，HTTPS 用 1 |
| 登录提示被锁定 | 连续输错 5 次锁 15 分钟，等待或让管理员在用户管理里解锁 |
| 内存不足，容器被杀 | 确认已加虚拟内存；或在 ECS 控制台升级到 4G |

## 十、附件

- 默认（不配 OSS）：附件存在服务器的 `attachments` 数据卷里，备份容器每次会把它打成 `fm-attachments-<时间>.tar.gz` 放进 `backups` 卷，与数据库备份成对。
- 想更稳妥：在 `.env` 里取消注释并填全 `FM_OSS_*` 四项（见 `.env.example`），附件改存阿里云 OSS，不依赖这台服务器。注意：切换后，已经存在本机卷里的旧附件不会自动迁移。
- 恢复附件：`dc exec backup sh -c 'mkdir -p /tmp/restore && tar -xzf /backups/fm-attachments-XXXX.tar.gz -C /tmp/restore'`，确认内容后再复制回 `attachments` 卷（该卷在备份容器里是只读的，需要另起临时容器挂载读写）。附件与数据库要对应同一时间点。

## 十一、以后升级到 HTTPS / 迁移到 RDS

- **HTTPS**：买域名并完成 ICP 备案（国内服务器必须），在云负载均衡（SLB/ALB）上配置证书，让 443 转发到服务器 80；把 `.env` 的 `FM_COOKIE_SECURE` 改为 `1`，设置 `FM_REAL_IP_FROM`（负载均衡所在网段，见 `.env.example`），然后 `dc up -d` 重启。
- **迁移到 RDS**：用 `pg_backup.sh` 备份，再用 `pg_restore.sh` 恢复到 RDS 的新库，把 `DATABASE_URL` 改成 RDS 地址，并停用 `docker-compose.prod.yml`（改用 `docker-compose.yml`）。

## 附录：开启 SSH 密码登录（可选）

仅当确实需要从自己电脑用 `ssh` / `scp` 登录时才做。开启后 root 密码被暴力破解的风险上升，**root 密码必须足够复杂**，用完建议关闭或改为密钥登录。在 Workbench 里执行：

```bash
sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config && sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config && ls /etc/ssh/sshd_config.d/ && systemctl restart ssh
```

若 `sshd_config.d/` 里有文件（如 `60-cloudimg-settings.conf`）写了 `PasswordAuthentication no`，它会覆盖上面的设置，需要同样改成 `yes`。如果还没设过 root 密码，先在 ECS 控制台「重置密码」（需要重启实例）。
