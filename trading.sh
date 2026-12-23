#!/bin/bash
# One command for both programs:  Trade Easy (http://localhost:8810)  and  Trade Easy Flow (http://localhost:4600)
#
#   ./trading.sh start     start whatever is not running yet, then open both in the browser
#   ./trading.sh stop      stop both
#   ./trading.sh restart   stop, then start
#   ./trading.sh status    what is running, and whether the Angel One feed is live
#   ./trading.sh logs      follow both logs (Ctrl-C to leave)
#
# Both read your Angel One keys from their own files (market-lab/data/settings.json and tredye-noti/.env).
# Logs: ./logs/trade-easy.log and ./logs/trade-easy-flow.log

ROOT="$(cd "$(dirname "$0")" && pwd)"
ML="$ROOT/market-lab"
TR="$ROOT/tredye-noti"
LOGS="$ROOT/logs"
ML_PORT=8810
TR_PORT=4600
mkdir -p "$LOGS"

listening() { lsof -ti tcp:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

wait_for() {  # wait_for <port> <seconds>
  local i=0
  while [ "$i" -lt "$2" ]; do listening "$1" && return 0; sleep 1; i=$((i + 1)); done
  return 1
}

start_tredye() {
  if listening "$TR_PORT"; then echo "  Trade Easy Flow already running  (http://localhost:$TR_PORT)"; return; fi
  [ -f "$TR/.env" ] || { echo "  Trade Easy Flow cannot start: $TR/.env is missing (it holds the Angel One keys)"; return; }
  (
    export NVM_DIR="$HOME/.nvm"
    # Trade Easy Flow needs Node 22.5 or newer
    . "$NVM_DIR/nvm.sh" >/dev/null 2>&1
    nvm use 22.19.0 >/dev/null 2>&1 || nvm use 22 >/dev/null 2>&1 || nvm use 24 >/dev/null 2>&1
    cd "$TR" && nohup node --env-file-if-exists=.env src/index.js >>"$LOGS/trade-easy-flow.log" 2>&1 </dev/null &
  )
  if wait_for "$TR_PORT" 30; then echo "  Trade Easy Flow started          (http://localhost:$TR_PORT)"; else echo "  Trade Easy Flow did not start: see $LOGS/trade-easy-flow.log"; fi
}

start_marketlab() {
  if listening "$ML_PORT"; then echo "  Trade Easy      already running  (http://localhost:$ML_PORT)"; return; fi
  [ -x "$ML/.venv/bin/python" ] || { echo "  Trade Easy      cannot start: run install.sh in $ML first"; return; }
  ( cd "$ML" && nohup .venv/bin/python -u app.py >>"$LOGS/trade-easy.log" 2>&1 </dev/null & )
  if wait_for "$ML_PORT" 30; then echo "  Trade Easy      started          (http://localhost:$ML_PORT; its data takes about a minute to fill in)"; else echo "  Trade Easy      did not start: see $LOGS/trade-easy.log"; fi
}

stop_port() {  # stop_port <name> <port>
  local pids
  pids="$(lsof -ti tcp:"$2" -sTCP:LISTEN 2>/dev/null)"
  if [ -z "$pids" ]; then echo "  $1  not running"; return; fi
  kill $pids 2>/dev/null
  local i=0
  while listening "$2" && [ "$i" -lt 10 ]; do sleep 1; i=$((i + 1)); done
  listening "$2" && kill -9 $pids 2>/dev/null
  echo "  $1  stopped"
}

show_status() {
  echo "Status:"
  if listening "$ML_PORT"; then
    s="$(curl -s -m 4 "http://localhost:$ML_PORT/api/rt/status" | python3 -c "import json,sys; d=json.load(sys.stdin); print(d.get('name') or d.get('mode'), '-', d.get('state'), '-', d.get('subscribed'), 'symbols')" 2>/dev/null)"
    echo "  Trade Easy      running  http://localhost:$ML_PORT   ${s:+live feed: $s}"
  else echo "  Trade Easy      stopped"; fi
  if listening "$TR_PORT"; then
    s="$(curl -s -m 4 "http://localhost:$TR_PORT/api/state" | python3 -c "import json,sys; d=json.load(sys.stdin); b=d.get('broker') or {}; print(d.get('sourceMode'), '-', b.get('provider'), 'connected' if b.get('connected') else 'NOT connected', '-', d.get('orderflowMeta',{}).get('totalStocks'), 'stocks')" 2>/dev/null)"
    echo "  Trade Easy Flow running  http://localhost:$TR_PORT/app/orderblock   ${s:+feed: $s}"
  else echo "  Trade Easy Flow stopped"; fi
}

case "${1:-start}" in
  start)
    echo "Starting:"
    start_tredye      # first, so Trade Easy's order-flow ranking can read it
    start_marketlab
    if [ -z "$NO_OPEN" ] && command -v open >/dev/null; then open "http://localhost:$ML_PORT" "http://localhost:$TR_PORT/app/orderblock"; fi
    echo; show_status
    ;;
  stop)
    echo "Stopping:"
    stop_port "Trade Easy" "$ML_PORT"
    stop_port "Trade Easy Flow" "$TR_PORT"
    ;;
  restart)
    "$0" stop
    sleep 2
    "$0" start
    ;;
  status)
    show_status
    ;;
  logs)
    tail -n 20 -f "$LOGS/trade-easy.log" "$LOGS/trade-easy-flow.log"
    ;;
  *)
    echo "Use: $0 start | stop | restart | status | logs"
    exit 1
    ;;
esac
