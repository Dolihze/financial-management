#!/bin/sh
# 网页「恢复备份」的执行器：由 backup_loop.sh 在收到恢复请求时调用，也可以在服务器上手动运行。
# 恢复永远是「换库」，不是「覆盖」：
#   1. 校验备份文件（.sha256 若存在、pg_restore --list、核心表）；
#   2. 先给当前库做一次「还原点」备份（失败则中止，不恢复）；
#   3. 把备份恢复到一个全新的空库 fm_restore_<时间>（单事务，失败整体丢弃，原库完全没动）；
#   4. 核对恢复出来的库：迁移版本必须都是当前程序认识的（否则后端换库后会拒绝启动）；
#   5. 禁止连接 + 踢掉后端连接 → 当前库改名 fm_old_<时间>（保留，不删除）→ 新库改名为当前库名 → 放开连接。
#      任何一步失败都会把名字改回去。
# 旧库 fm_old_<时间> 就是「还原点」：想退回去，把两个库名换回来即可（见 docs/deploy-single-server.md）。
#
# 用法：
#   DATABASE_URL=postgres://用户:密码@主机:5432/fm  RESTORE_FILE=/path/fm-xxx.dump  KNOWN_MIGRATIONS="1 2" \
#     BACKUP_DIR=/backups  ./restore_worker.sh
#
# 环境变量：
#   DATABASE_URL      必填。当前正在使用的库（取库名、主机、账号；账号必须是超级用户或库的所有者且有 CREATEDB）
#   RESTORE_FILE      必填。要恢复的 .dump 文件
#   KNOWN_MIGRATIONS  必填。当前程序认识的迁移版本号，空格分隔（见 apps/server/src/db/migrations.ts）。
#                     恢复出来的库里出现不在这个列表里的版本就拒绝换库
#   BACKUP_DIR        还原点备份输出目录，默认 /backups
#   RESTORE_STATUS    可选。状态文件路径；每个阶段会写一行 JSON 方便网页展示进度
#
# 退出码：0 成功；2 备份文件无效；3 校验和不匹配；4 还原点备份失败；5 恢复到新库失败；
#         6 备份比当前程序新（拒绝换库）；7 换库失败（已回滚）；64 参数错误
set -eu

: "${DATABASE_URL:?请设置 DATABASE_URL（当前使用的库）}"
: "${RESTORE_FILE:?请设置 RESTORE_FILE（要恢复的 .dump 文件）}"
: "${KNOWN_MIGRATIONS:?请设置 KNOWN_MIGRATIONS（当前程序认识的迁移版本号，空格分隔）}"
BACKUP_DIR="${BACKUP_DIR:-/backups}"
STATUS_FILE="${RESTORE_STATUS:-}"

for c in pg_restore psql pg_dump; do
  command -v "$c" >/dev/null 2>&1 || { echo "未找到 $c" >&2; exit 127; }
done
[ -f "$RESTORE_FILE" ] || { echo "备份文件不存在: $RESTORE_FILE" >&2; exit 2; }

log() { echo "[$(date -u +%FT%TZ)] $*"; }
status() {
  # status <phase> <message>：写一行 JSON 到状态文件（先写临时文件再改名，读的人不会读到半行）
  [ -n "$STATUS_FILE" ] || return 0
  printf '{"phase":"%s","message":"%s","at":"%s"}\n' "$1" "$2" "$(date -u +%FT%TZ)" > "$STATUS_FILE.tmp" && mv "$STATUS_FILE.tmp" "$STATUS_FILE" || true
}
fail() { code="$1"; shift; log "恢复失败：$*" >&2; status failed "$*"; exit "$code"; }

# ---- 从连接串里取出「库名」和「指向维护库 postgres 的连接串」----
# 连接串形如 postgres://user:pass@host:5432/dbname；不带查询参数（与后端 parseDatabaseUrl 的要求一致）
case "$DATABASE_URL" in *\?*) echo "DATABASE_URL 不允许带查询参数" >&2; exit 64 ;; esac
DB_NAME="${DATABASE_URL##*/}"
BASE_URL="${DATABASE_URL%/*}"
[ -n "$DB_NAME" ] && [ "$BASE_URL" != "$DATABASE_URL" ] || { echo "无法从 DATABASE_URL 解析库名" >&2; exit 64; }
ADMIN_URL="$BASE_URL/postgres"
case "$DB_NAME" in *[!A-Za-z0-9_]*) echo "库名只能包含字母数字和下划线: $DB_NAME" >&2; exit 64 ;; esac

# 临时库 / 旧库名里的时间戳。RESTORE_STAMP 仅供演练脚本注入固定值以制造「改名撞名」来验证回滚，正常运行不要设置
STAMP="${RESTORE_STAMP:-$(date -u +%Y%m%dT%H%M%SZ | tr 'A-Z' 'a-z')}"
case "$STAMP" in *[!a-z0-9]*) echo "RESTORE_STAMP 只能包含小写字母和数字" >&2; exit 64 ;; esac
NEW_DB="${DB_NAME}_restore_${STAMP}"
OLD_DB="${DB_NAME}_old_${STAMP}"
NEW_URL="$BASE_URL/$NEW_DB"

psql_admin() { psql "$ADMIN_URL" -X -v ON_ERROR_STOP=1 -A -t "$@"; }

# ---------- 1. 校验备份文件 ----------
status validating "正在校验备份文件"
log "校验备份文件 $RESTORE_FILE"
if [ -f "$RESTORE_FILE.sha256" ]; then
  ( cd "$(dirname "$RESTORE_FILE")" && sha256sum -c "$(basename "$RESTORE_FILE").sha256" >/dev/null ) || fail 3 "校验和不匹配：备份文件已损坏或被修改"
else
  log "提示：没有 .sha256 校验文件（从网页下载再上传的备份没有），跳过校验和核对，改用结构校验"
fi
LIST="$(pg_restore --list "$RESTORE_FILE" 2>/dev/null)" || fail 2 "不是有效的 PostgreSQL 备份文件（pg_restore 读不出目录）"
for t in app_user tx tx_line account audit_log schema_migrations; do
  echo "$LIST" | grep -q "TABLE public $t " || fail 2 "备份里没有找到核心表 $t，不是本系统的备份"
done

# ---------- 2. 还原点：先备份当前库 ----------
status snapshotting "正在为当前数据做还原点备份"
log "为当前库 $DB_NAME 做还原点备份"
mkdir -p "$BACKUP_DIR"
SNAP="$BACKUP_DIR/fm-$(date -u +%Y%m%dT%H%M%SZ).dump"
if ! pg_dump --format=custom --compress=6 --no-password --dbname="$DATABASE_URL" --file="$SNAP.partial"; then
  rm -f "$SNAP.partial"
  fail 4 "还原点备份失败，已中止（当前数据没有任何改动）"
fi
mv "$SNAP.partial" "$SNAP"
( cd "$BACKUP_DIR" && sha256sum "$(basename "$SNAP")" > "$(basename "$SNAP").sha256" )
log "还原点已保存：$SNAP"

# ---------- 3. 恢复到全新的空库 ----------
status restoring "正在把备份恢复到临时新库"
log "创建新库 $NEW_DB 并恢复"
psql_admin -c "CREATE DATABASE \"$NEW_DB\"" >/dev/null || fail 5 "无法创建新库 $NEW_DB"
drop_new() { psql_admin -c "DROP DATABASE IF EXISTS \"$NEW_DB\"" >/dev/null 2>&1 || true; }
if ! pg_restore --no-password --exit-on-error --single-transaction --no-owner --dbname="$NEW_URL" "$RESTORE_FILE"; then
  drop_new
  fail 5 "恢复到新库失败，已丢弃新库（当前数据没有任何改动）"
fi

# ---------- 4. 核对恢复出来的库 ----------
status verifying "正在核对恢复出来的数据"
# tr -d '\r'：Windows 版 psql 的输出行尾带回车符，不去掉会让「1\r」对不上「1」，把正常备份误判成新版本
APPLIED="$(psql "$NEW_URL" -X -A -t -c "SELECT version FROM schema_migrations ORDER BY version" | tr -d '\r' | tr '\n' ' ')"
for v in $APPLIED; do
  ok=0
  for k in $KNOWN_MIGRATIONS; do [ "$v" = "$k" ] && ok=1; done
  if [ "$ok" -ne 1 ]; then
    drop_new
    fail 6 "这份备份来自更新版本的程序（数据库结构版本 v$v 当前程序不认识）。请先把服务器程序更新到最新再恢复；当前数据没有任何改动"
  fi
done
ROWS="$(psql "$NEW_URL" -X -A -t -F '=' -c "SELECT 'users', count(*) FROM app_user UNION ALL SELECT 'accounts', count(*) FROM account UNION ALL SELECT 'transactions', count(*) FROM tx" | tr -d '\r' | tr '\n' ' ')"
log "新库核对：$ROWS（迁移版本：$APPLIED）"

# ---------- 5. 换库 ----------
status swapping "正在切换到恢复后的数据"
log "切换：$DB_NAME -> $OLD_DB，$NEW_DB -> $DB_NAME"
SWAPPED=0
rollback_swap() {
  # 尽力把名字改回去：先让「新库名占着的 DB_NAME」让位，再把旧库改回来
  psql_admin -c "ALTER DATABASE \"$DB_NAME\" WITH ALLOW_CONNECTIONS false" >/dev/null 2>&1 || true
  psql_admin -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname IN ('$DB_NAME') AND pid <> pg_backend_pid()" >/dev/null 2>&1 || true
  if [ "$SWAPPED" -eq 1 ]; then
    psql_admin -c "ALTER DATABASE \"$DB_NAME\" RENAME TO \"$NEW_DB\"" >/dev/null 2>&1 || true
  fi
  psql_admin -c "ALTER DATABASE \"$OLD_DB\" RENAME TO \"$DB_NAME\"" >/dev/null 2>&1 || true
  psql_admin -c "ALTER DATABASE \"$DB_NAME\" WITH ALLOW_CONNECTIONS true" >/dev/null 2>&1 || true
}
# 先禁止新连接，再踢掉现有连接（后端连接池之后会自动重连到新的库）；两次踢是为了覆盖「刚踢完又有连接挤进来」的极小窗口
if ! psql_admin -c "ALTER DATABASE \"$DB_NAME\" WITH ALLOW_CONNECTIONS false" >/dev/null; then
  drop_new; fail 7 "无法禁止当前库的新连接，已放弃切换（当前数据没有任何改动）"
fi
psql_admin -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$DB_NAME' AND pid <> pg_backend_pid()" >/dev/null || true
sleep 1
psql_admin -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$DB_NAME' AND pid <> pg_backend_pid()" >/dev/null || true

if ! psql_admin -c "ALTER DATABASE \"$DB_NAME\" RENAME TO \"$OLD_DB\"" >/dev/null; then
  rollback_swap; drop_new; fail 7 "旧库改名失败，已回滚（当前数据没有任何改动）"
fi
SWAPPED=1
# 仅供演练：RESTORE_TEST_HOOK=after_old_rename 时，在「旧库已改名、新库尚未改名」的空窗期里执行一条 SQL，
# 用来制造第二步改名失败，验证此时必须把旧库改回原名（否则 fm 不存在，后端整个连不上）。正常运行不要设置
if [ -n "${RESTORE_TEST_HOOK_SQL:-}" ]; then
  psql_admin -c "$RESTORE_TEST_HOOK_SQL" >/dev/null 2>&1 || true
fi
if ! psql_admin -c "ALTER DATABASE \"$NEW_DB\" RENAME TO \"$DB_NAME\"" >/dev/null; then
  # 新库改名失败：此刻 DB_NAME 这个名字不存在（旧库已改名走了），后端整个连不上，必须尽快把旧库改回来。
  # 如果有别的库在空窗里抢占了 DB_NAME，先把它挪到一个带时间戳的名字下保留（不删除），再把旧库改回。
  if ! psql_admin -c "ALTER DATABASE \"$OLD_DB\" RENAME TO \"$DB_NAME\"" >/dev/null 2>&1; then
    SQUATTER="${DB_NAME}_squatter_${STAMP}"
    psql_admin -c "ALTER DATABASE \"$DB_NAME\" WITH ALLOW_CONNECTIONS false" >/dev/null 2>&1 || true
    psql_admin -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '$DB_NAME' AND pid <> pg_backend_pid()" >/dev/null 2>&1 || true
    psql_admin -c "ALTER DATABASE \"$DB_NAME\" RENAME TO \"$SQUATTER\"" >/dev/null 2>&1 || true
    psql_admin -c "ALTER DATABASE \"$OLD_DB\" RENAME TO \"$DB_NAME\"" >/dev/null 2>&1 || log "严重：无法把旧库 $OLD_DB 改回 $DB_NAME，请手动执行 ALTER DATABASE $OLD_DB RENAME TO $DB_NAME" >&2
  fi
  psql_admin -c "ALTER DATABASE \"$DB_NAME\" WITH ALLOW_CONNECTIONS true" >/dev/null 2>&1 || true
  drop_new
  fail 7 "新库改名失败，已回滚到原来的数据"
fi
psql_admin -c "ALTER DATABASE \"$DB_NAME\" WITH ALLOW_CONNECTIONS true" >/dev/null || log "警告：放开新库连接失败，请手动执行 ALTER DATABASE $DB_NAME WITH ALLOW_CONNECTIONS true"
psql_admin -c "ALTER DATABASE \"$OLD_DB\" WITH ALLOW_CONNECTIONS true" >/dev/null 2>&1 || true

status done "恢复完成：${ROWS}。恢复前的数据保存在库 $OLD_DB 和备份 $(basename "$SNAP")"
log "恢复完成：$ROWS"
log "恢复前的数据保存在库 $OLD_DB，和备份文件 $SNAP（想退回去见部署手册「撤销恢复」）"
