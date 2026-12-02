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

run_backup() {
  ok=1
  /bin/sh /scripts/pg_backup.sh || ok=0
  backup_attachments || ok=0
  if [ "$ok" -eq 1 ]; then
    echo "[$(date -u +%FT%TZ)] 备份成功"
  else
    echo "[$(date -u +%FT%TZ)] 备份失败，请检查上面的错误；下一个周期会重试" >&2
  fi
}

echo "[$(date -u +%FT%TZ)] 备份服务已启动：启动时先备份一次，之后每天 UTC ${HOUR}:00 备份"
run_backup

LAST_DAY=""
while true; do
  # 每 60 秒醒来检查一次；同一天只跑一次
  sleep 60
  NOW_HOUR="$(date -u +%H | sed 's/^0//')"
  [ -n "$NOW_HOUR" ] || NOW_HOUR=0
  TODAY="$(date -u +%Y%m%d)"
  if [ "$NOW_HOUR" -eq "$HOUR" ] && [ "$TODAY" != "$LAST_DAY" ]; then
    LAST_DAY="$TODAY"
    run_backup
  fi
done
