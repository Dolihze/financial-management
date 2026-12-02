#!/bin/sh
# 备份容器的入口：每天在指定的整点（UTC）调用一次 pg_backup.sh，永不退出。
# 容器启动时先立刻备份一次（顺便验证备份链路是否正常），之后每天定点执行。
#
# 环境变量：
#   FM_BACKUP_HOUR_UTC  每天几点备份（UTC，0-23），默认 19（= 北京时间次日 03:00）
#   其余（DATABASE_URL / BACKUP_DIR / KEEP_DAYS）由 pg_backup.sh 读取
#
# 备份失败不会让容器退出（否则会被 restart 策略反复拉起刷屏），只在日志里写「备份失败」，下一个周期再试。
set -u

HOUR="${FM_BACKUP_HOUR_UTC:-19}"
case "$HOUR" in
  ''|*[!0-9]*) echo "FM_BACKUP_HOUR_UTC 必须是 0-23 的整数，当前是: $HOUR" >&2; exit 64 ;;
esac
[ "$HOUR" -ge 0 ] && [ "$HOUR" -le 23 ] || { echo "FM_BACKUP_HOUR_UTC 必须在 0-23 之间: $HOUR" >&2; exit 64; }

ATT_DIR="${ATTACHMENTS_DIR:-/data/attachments}"
BACKUP_DIR="${BACKUP_DIR:-/backups}"
KEEP_DAYS="${KEEP_DAYS:-14}"

# 附件目录非空时打成 tar.gz（与数据库备份同一时间点，恢复时成对使用）；使用 OSS 时目录为空，直接跳过
backup_attachments() {
  [ -d "$ATT_DIR" ] || return 0
  [ -n "$(ls -A "$ATT_DIR" 2>/dev/null)" ] || return 0
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  out="$BACKUP_DIR/fm-attachments-$stamp.tar.gz"
  if tar -czf "$out.partial" -C "$ATT_DIR" . && mv "$out.partial" "$out"; then
    echo "[$(date -u +%FT%TZ)] 附件备份完成：$out"
  else
    rm -f "$out.partial"
    echo "[$(date -u +%FT%TZ)] 附件备份失败" >&2
    return 1
  fi
  if [ "$KEEP_DAYS" -gt 0 ]; then
    find "$BACKUP_DIR" -maxdepth 1 -name 'fm-attachments-*.tar.gz' -mtime +"$KEEP_DAYS" -exec rm -f {} \;
  fi
}

# 库里是否已有核心业务表（表由后端首次启动时建立）。后端还没起来或起不来时库是空的，
# 这时备份只会得到一份被 pg_backup.sh 拒绝的空备份，并在日志里留下误导性的「备份失败」
has_core_tables() {
  command -v psql >/dev/null 2>&1 || return 0   # 没有 psql 就不判断，交给 pg_backup.sh 自己校验
  n="$(psql "$DATABASE_URL" -X -A -t -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_name='app_user'" 2>/dev/null || echo 0)"
  [ "$n" = "1" ]
}

run_backup() {
  ok=1
  if ! has_core_tables; then
    echo "[$(date -u +%FT%TZ)] 备份失败：数据库里没有业务表（后端从未成功启动过？），请检查 server 日志；下一个周期会重试" >&2
    return 0
  fi
  /bin/sh /scripts/pg_backup.sh || ok=0
  backup_attachments || ok=0
  if [ "$ok" -eq 1 ]; then
    echo "[$(date -u +%FT%TZ)] 备份成功"
  else
    echo "[$(date -u +%FT%TZ)] 备份失败，请检查上面的错误；下一个周期会重试" >&2
  fi
}

echo "[$(date -u +%FT%TZ)] 备份服务已启动：先等后端建好表再备份一次，之后每天 UTC ${HOUR}:00 备份"
waited=0
until has_core_tables; do
  if [ "$waited" -ge 300 ]; then
    echo "[$(date -u +%FT%TZ)] 等了 5 分钟库里仍没有业务表（后端可能没有正常启动），跳过启动时的备份；请检查 server 日志。每日定时备份不受影响" >&2
    break
  fi
  sleep 10
  waited=$((waited + 10))
done
if has_core_tables; then
  run_backup
fi

# 「立即备份」请求：管理员在网页上点按钮时，后端往 $BACKUP_DIR/.requests/ 写一个空的 *.req 文件。
# 这里每 2 秒看一眼；有请求就先把请求文件全部删掉（合并：同时来多个只备份一次；备份期间新来的请求会触发下一次），再备份。
REQ_DIR="$BACKUP_DIR/.requests"
# 备份卷由本容器（root）创建，而后端以非 root 的 node 用户运行：请求目录必须由这里创建并开放写权限，
# 否则后端写不进去（已存在的旧卷也一样，Dockerfile 里预建目录的授权对已存在的卷不生效）。
# 备份文件本身仍是 root 的 0644，后端只能读、不能改或删。
mkdir -p "$REQ_DIR" 2>/dev/null || true
chmod 1777 "$REQ_DIR" 2>/dev/null || true

take_requests() {
  found=0
  for f in "$REQ_DIR"/*.req; do
    [ -e "$f" ] || continue
    rm -f "$f" && found=1
  done
  [ "$found" -eq 1 ]
}

LAST_DAY=""
tick=0
while true; do
  sleep 2
  tick=$((tick + 1))

  if take_requests; then
    echo "[$(date -u +%FT%TZ)] 收到管理员的立即备份请求"
    run_backup
  fi

  # 每 30 次（约 60 秒）检查一次是否到了每日备份的整点；同一天只跑一次
  if [ "$tick" -ge 30 ]; then
    tick=0
    NOW_HOUR="$(date -u +%H | sed 's/^0//')"
    [ -n "$NOW_HOUR" ] || NOW_HOUR=0
    TODAY="$(date -u +%Y%m%d)"
    if [ "$NOW_HOUR" -eq "$HOUR" ] && [ "$TODAY" != "$LAST_DAY" ]; then
      LAST_DAY="$TODAY"
      run_backup
    fi
  fi
done
