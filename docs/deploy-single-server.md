# 单台云服务器部署手册（数据库装在同一台机器）

适用：公司内部少量用户，一台云服务器（Ubuntu 22.04，建议 2 核 4G）跑全部服务。
上线前先读「风险」一节。

## 一、架构

```
浏览器 / 桌面端 ──HTTP(S)──> web 容器（Nginx，:80）──> server 容器（后端）──> postgres 容器（数据库）
                                                                             backup 容器（每天备份）
```

- 对外只开放 **80（以及将来的 443）**。数据库和后端不对公网开放。
- 数据保存在 Docker 数据卷：`pgdata`（数据库）、`backups`（备份文件）。重启、重新部署都不会丢。
- 附件：没配置 OSS 时存在 `attachments` 数据卷里（重建容器不会丢），备份容器会把它一并打包。多机部署或想更稳妥时再改用 OSS（见「附件」一节）。

## 二、风险（务必知道）

1. 数据库与程序在同一台机器：**服务器坏了 / 硬盘坏了 / 被误删，数据一起没**。
2. 备份默认只存在**同一台服务器**的 `backups` 卷里，这挡不住服务器整体故障。必须定期把备份拷到别处（见「异地备份」）。
3. 试运行（HTTP、无域名）阶段不要放真实财务数据。

## 三、首次部署

以下命令在服务器上执行。

### 1. 安装 Docker

```bash
curl -fsSL https://get.docker.com | sh
docker compose version     # 需要 v2.24 或更高（compose 文件用到了 !override）
```

### 2. 获取代码

```bash
git clone <你的仓库地址> financial-management
cd financial-management
```

### 3. 填写配置

```bash
cp .env.example .env
nano .env
```

至少填写这些（其余保持默认）：

```
FM_PG_PASSWORD=          # 只用字母数字，例如 openssl rand -hex 16 的输出
FM_JWT_SECRET=           # 至少 32 字节，例如 openssl rand -base64 48 的输出
FM_BOOTSTRAP_ADMIN_USER=admin
FM_BOOTSTRAP_ADMIN_PASSWORD=   # 管理员初始密码，要复杂
FM_COOKIE_SECURE=0       # 试运行（HTTP）用 0；配好 HTTPS 后改为 1
FM_TRUST_PROXY=0         # 这一项在 compose 里已强制为 1，这里不用改
```

`DATABASE_URL` 不用管：`docker-compose.prod.yml` 会让后端自动连容器内的数据库。

```bash
chmod 600 .env           # 只有你自己能读
```

### 4. 启动

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

首次构建要几分钟。查看状态：

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml ps
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs -f server
```

`server` 显示 `healthy` 后，`web` 才会启动。

> 以后所有 compose 命令都要带 `-f docker-compose.yml -f docker-compose.prod.yml`。
> 嫌长可以设置环境变量：`export COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml`，之后直接用 `docker compose ...`。

### 5. 开放端口并访问

- 云控制台「安全组」：入方向只放行 **80**（以及 SSH 的 22，建议限制为你自己的 IP）。**不要**放行 5432 和 17890。
- 浏览器打开 `http://服务器公网IP`，用 `FM_BOOTSTRAP_ADMIN_USER / PASSWORD` 登录。
- 登录后在「用户」里创建其他账号；然后可以把 `.env` 里的 `FM_BOOTSTRAP_ADMIN_PASSWORD` 删掉。

## 四、自动备份

`backup` 容器会在**启动时备份一次**，之后**每天北京时间凌晨 3 点**备份一次（`FM_BACKUP_HOUR_UTC` 可改），保留 `FM_BACKUP_KEEP_DAYS`（默认 14）天。

查看备份是否成功：

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml logs --tail 50 backup
# 成功会看到：备份成功；失败会看到：备份失败
```

列出备份文件：

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml exec backup ls -lh /backups
```

### 异地备份（强烈建议）

把备份拷到你自己的电脑（在**你的 Windows 电脑**的 PowerShell 里）：

```powershell
# 先在服务器上把备份卷导出到一个目录（只需一次性设置时看一下卷路径）
ssh root@服务器IP "docker run --rm -v financial-management_backups:/b -v /root/fm-backups-out:/out alpine sh -c 'cp -a /b/. /out/'"
scp -r root@服务器IP:/root/fm-backups-out ./fm-backups
```

卷名取决于目录名（`<目录名>_backups`），用 `docker volume ls` 确认。最好每周至少拷一次；有条件的话用 `ossutil` 或定时任务把备份传到阿里云 OSS 的另一个桶。

## 五、恢复

**永远恢复到新库，验证后再切换，不要直接覆盖正在使用的库。**

```bash
alias dc='docker compose -f docker-compose.yml -f docker-compose.prod.yml'

# 1) 选一个备份文件
dc exec backup ls -lh /backups

# 2) 新建空库
dc exec postgres psql -U fm -d postgres -c "CREATE DATABASE fm_restore"

# 3) 恢复到新库（备份容器里有 pg_restore.sh；host 是 postgres）
dc exec -e TARGET_DATABASE_URL="postgres://fm:你的密码@postgres:5432/fm_restore" backup \
  /bin/sh /scripts/pg_restore.sh /backups/fm-XXXXXXXXTXXXXXXZ.dump
```

核对行数无误后，把 `docker-compose.prod.yml` 里 `server` 的 `DATABASE_URL` 末尾库名 `fm` 改成 `fm_restore`，重启 `server`。

更多说明见 `docs/backup-restore.md`（其中 RDS 相关内容在单机方案下不适用）。

## 六、日常维护

| 要做的事 | 命令 |
|---|---|
| 更新程序 | `git pull` 然后 `dc up -d --build`（数据库与备份卷不受影响） |
| 重启全部 | `dc restart` |
| 看日志 | `dc logs -f server` |
| 查看磁盘 | `df -h`、`docker system df` |
| 清理旧镜像 | `docker image prune -f`（**不要**加 `--volumes`，会删数据卷） |

**绝对不要执行** `docker compose down -v` 或 `docker volume rm ...pgdata`，这会删除全部数据。普通的 `down`（不带 `-v`）是安全的。

## 七、附件

- 默认（不配 OSS）：附件存在服务器的 `attachments` 数据卷里，备份容器每次会把它打成 `fm-attachments-<时间>.tar.gz` 放进 `backups` 卷，与数据库备份成对。
- 想更稳妥：在 `.env` 里配置 `FM_OSS_*`，附件改存阿里云 OSS（见 `.env.example`），这样附件不依赖这台服务器。注意：切换后，已经存在本机卷里的旧附件不会自动迁移。
- 恢复附件：`dc exec backup tar -xzf /backups/fm-attachments-XXXX.tar.gz -C /tmp/restore`（先建目录），确认后再复制回 `attachments` 卷。附件与数据库要对应同一时间点。

## 八、以后升级到 HTTPS / 迁移到 RDS

- HTTPS：买域名并备案后，在云负载均衡上配置证书，把 `.env` 的 `FM_COOKIE_SECURE` 改为 `1`，并设置 `FM_REAL_IP_FROM`（见 `.env.example`）。
- 迁移到 RDS：用 `pg_backup.sh` 备份，再用 `pg_restore.sh` 恢复到 RDS 的新库，把 `DATABASE_URL` 改成 RDS 地址，并停用 `docker-compose.prod.yml`。
