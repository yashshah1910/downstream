#!/bin/sh
# Start, stop or check the background collector (pool tape + wallet follow-ups).
# On macOS it runs under `caffeinate -i` so the machine does not idle-sleep while collecting.
# Stop only touches this checkout's collector: the pid in data/collector.pid and its child process.
cd "$(dirname "$0")/.." || exit 1
PIDFILE=data/collector.pid
LOG=data/logs/collector.log
mkdir -p data/logs
running() { [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; }
case "$1" in
  start)
    if running; then echo "collector already running (pid $(cat "$PIDFILE"))"; exit 0; fi
    if command -v caffeinate >/dev/null 2>&1; then nohup caffeinate -i node --no-warnings src/cli.ts loop >> "$LOG" 2>&1 &
    else nohup node --no-warnings src/cli.ts loop >> "$LOG" 2>&1 & fi
    echo $! > "$PIDFILE"; echo "collector started (pid $!), log: $LOG" ;;
  stop)
    if running; then pid="$(cat "$PIDFILE")"; pkill -P "$pid" 2>/dev/null; kill "$pid"; rm -f "$PIDFILE"; echo "collector stopped"; else echo "collector not running"; fi ;;
  status)
    if running; then echo "collector running (pid $(cat "$PIDFILE"))"; else echo "collector not running"; fi
    tail -n 5 "$LOG" 2>/dev/null ;;
  *) echo "usage: $0 start|stop|status"; exit 2 ;;
esac
