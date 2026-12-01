#!/bin/sh
# 把备份恢复到「一个新的空库」。**永远不要直接恢复到正在使用的生产库**：
# 先恢复到新库、校验数据无误，再决定是切换应用的 DATABASE_URL，还是只导出需要的数据。
#
# 用法：
#   TARGET_DATABASE_URL=postgres://用户:密码@主机:5432/新库名 ./pg_restore.sh /backups/fm-20260101T000000Z.dump
#
# 环境变量：
#   TARGET_DATABASE_URL  必填。目标库（必须已创建且为空；脚本拒绝往非空库恢复，防止覆盖已有数据）
#
# 做了什么：
#   1. 核对 .sha256 校验和（有的话）；
#   2. 确认目标库是空的（没有任何用户表）；
#   3. pg_restore --exit-on-error --single-transaction：任何一步出错整体回滚，不会留下恢复一半的库；
#   4. 恢复后对核心表做行数核对并打印，方便与备份时对照。
set -eu

FILE="${1:?用法: pg_restore.sh <备份文件.dump>}"
: "${TARGET_DATABASE_URL:?请设置 TARGET_DATABASE_URL（一个新建的空库）}"

command -v pg_restore >/dev/null 2>&1 || { echo "未找到 pg_restore" >&2; exit 127; }
command -v psql >/dev/null 2>&1 || { echo "未找到 psql" >&2; exit 127; }
[ -f "$FILE" ] || { echo "备份文件不存在: $FILE" >&2; exit 1; }

if [ -f "$FILE.sha256" ]; then
  ( cd "$(dirname "$FILE")" && sha256sum -c "$(basename "$FILE").sha256" ) || { echo "校验和不匹配：备份文件已损坏或被修改，拒绝恢复" >&2; exit 3; }
else
  echo "警告：没有找到 $FILE.sha256，跳过校验和核对" >&2
fi

TABLES="$(psql "$TARGET_DATABASE_URL" -X -A -t -c "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'")"
if [ "$TABLES" != "0" ]; then
  echo "目标库不是空库（public 下已有 $TABLES 张表）。为避免覆盖已有数据，拒绝恢复。请先创建一个新的空库。" >&2
  exit 4
fi

echo "[$(date -u +%FT%TZ)] 开始恢复 $FILE -> 目标库"
pg_restore --no-password --exit-on-error --single-transaction --no-owner --dbname="$TARGET_DATABASE_URL" "$FILE"

echo "[$(date -u +%FT%TZ)] 恢复完成，核心表行数："
psql "$TARGET_DATABASE_URL" -X -A -t -F ' = ' -c "
  SELECT 'app_user', count(*) FROM app_user UNION ALL
  SELECT 'account', count(*) FROM account UNION ALL
  SELECT 'tx', count(*) FROM tx UNION ALL
  SELECT 'tx_line', count(*) FROM tx_line UNION ALL
  SELECT 'audit_log', count(*) FROM audit_log UNION ALL
  SELECT 'schema_migrations', count(*) FROM schema_migrations"