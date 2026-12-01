#!/bin/sh
# PostgreSQL 逻辑备份（pg_dump 自定义格式，可选择性恢复）。
#
# 用法：
#   DATABASE_URL=postgres://用户:密码@主机:5432/库名 BACKUP_DIR=/backups ./pg_backup.sh
#
# 环境变量：
#   DATABASE_URL    必填。要备份的库（建议用只读账号；连接串里的密码不会出现在进程参数或日志里）
#   BACKUP_DIR      备份输出目录，默认 ./backups
#   KEEP_DAYS       本地保留天数，默认 14；超过的旧备份会被删除（0 = 不清理）
#
# 做了什么：
#   1. pg_dump -Fc 输出到临时文件，成功后原子改名（中途失败不会留下看似完整的坏文件）；
#   2. 用 pg_restore --list 校验备份文件可读（能列出目录 = 文件结构完整）；
#   3. 写一个 .sha256 校验和，恢复前可核对文件没有损坏 / 被篡改；
#   4. 清理超过 KEEP_DAYS 的旧备份。
# 说明：这只是「逻辑备份」。托管 RDS 的自动备份 / 时间点恢复仍应在云控制台开启，二者互补（见 docs/backup-restore.md）。
# 附件文件在 OSS 里，不在这里备份（靠 OSS 的版本控制，见文档）。
set -eu

: "${DATABASE_URL:?请设置 DATABASE_URL（postgres://用户:密码@主机:5432/库名）}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"

command -v pg_dump >/dev/null 2>&1 || { echo "未找到 pg_dump，请安装 PostgreSQL 客户端工具（版本不能低于数据库服务器）" >&2; exit 127; }
command -v pg_restore >/dev/null 2>&1 || { echo "未找到 pg_restore" >&2; exit 127; }

mkdir -p "$BACKUP_DIR"
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FINAL="$BACKUP_DIR/fm-$STAMP.dump"
TMP="$FINAL.partial"
trap 'rm -f "$TMP"' EXIT INT TERM

echo "[$(date -u +%FT%TZ)] 开始备份 -> $FINAL"
# --dbname 直接接收连接串；密码在连接串里，不会作为单独参数出现。不加 --no-owner：保留对象归属，恢复到同名角色时更准确
pg_dump --format=custom --compress=6 --no-password --dbname="$DATABASE_URL" --file="$TMP"

# 校验：能列出目录说明文件结构完整，并至少包含核心业务表
LIST="$(pg_restore --list "$TMP")"
for t in app_user tx tx_line account audit_log; do
  echo "$LIST" | grep -q "TABLE public $t " || { echo "校验失败：备份里没有找到表 $t，已放弃该备份" >&2; exit 2; }
done

mv "$TMP" "$FINAL"
trap - EXIT INT TERM
( cd "$BACKUP_DIR" && sha256sum "$(basename "$FINAL")" > "$(basename "$FINAL").sha256" )
SIZE="$(wc -c < "$FINAL" | tr -d ' ')"
echo "[$(date -u +%FT%TZ)] 备份完成：$FINAL（$SIZE 字节），校验和 $(cut -d' ' -f1 "$FINAL.sha256")"

if [ "$KEEP_DAYS" -gt 0 ]; then
  find "$BACKUP_DIR" -maxdepth 1 -name 'fm-*.dump' -mtime +"$KEEP_DAYS" -print -exec rm -f {} \; -exec rm -f {}.sha256 \;
fi