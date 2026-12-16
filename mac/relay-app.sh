#!/bin/bash
# relay-app.sh <verb>: the packaged app and Docker Desktop on this Mac runner, for tests/e2e/relay-e2e.mjs.
#   start | kill | stop       the app with its CLI server on (stops only the app this script runs)
#   docker-restart | docker-stop | docker-start | vm-kill
DOCKER_APP=${DOCKER_APP:-/Applications/Docker.app}   # where Docker Desktop is; the workflow finds it after install
set -uo pipefail
APP=$(find "$SRC/release" -maxdepth 2 -name '*.app' | head -1)
CFG="$HOME/Library/Application Support/sentinel-node-manager-solana"
SOCK="$HOME/.sentinel-node-manager-solana/cli.sock"
CLI="$SRC/bin/sentinel-node-manager.js"
limit() { perl "$(dirname "$0")/limit.pl" "$@"; }   # hard kill: docker ignores SIGALRM
pids() { pgrep -f "$APP/Contents/" || true; }

docker_up() { limit 15 docker info --format '{{.OSType}}' > /dev/null 2>&1; }
wait_docker() {
  local t=$(date +%s)
  until docker_up; do
    [ $(( $(date +%s) - t )) -gt 600 ] && { echo "Docker did not answer within 600 s"; return 1; }
    sleep 5
  done
  echo "Docker answers after $(( $(date +%s) - t )) s"
}
wait_docker_gone() {
  local t=$(date +%s)
  while docker_up; do
    [ $(( $(date +%s) - t )) -gt 120 ] && { echo "Docker still answers after a stop"; return 1; }
    sleep 3
  done
  echo "Docker stopped"
}

stop_app() { # $1 = TERM or KILL
  local p; p=$(pids)
  [ -n "$p" ] && kill "-$1" $p
  for i in $(seq 1 30); do [ -z "$(pids)" ] && break; sleep 1; done
  [ -z "$(pids)" ] || { kill -KILL $(pids); sleep 2; }
  [ -z "$(pids)" ] || { echo "the app did not stop"; return 1; }
  # A killed app leaves both behind; the next start must not take them for a running app.
  rm -f "$CFG/cli-endpoint.json" "$SOCK"
  echo "app stopped ($1)"
}

answers() { [ -f "$CFG/cli-endpoint.json" ] && limit 20 node "$CLI" -e settings.get > /dev/null 2>&1; }

start_app() {
  answers && { echo "the app runs already"; return 0; }
  # Processes that do not answer (a hung app, or helpers left by a crash) would hold the start back: end them first.
  [ -n "$(pids)" ] && { echo "app processes that do not answer: ending them"; stop_app KILL || return 1; }
  rm -f "$CFG/cli-endpoint.json" "$SOCK"
  local bin="$APP/Contents/MacOS/$(defaults read "$APP/Contents/Info" CFBundleExecutable)"
  local t=$(date +%s)
  SNM_AUTO_START_CLI=1 SNM_AUTO_START_CLI_TOKEN=i-understand-this-opens-a-local-control-channel \
    nohup "$bin" >> "$RUNNER_TEMP/app-out.log" 2>&1 &
  while [ $(( $(date +%s) - t )) -lt 120 ]; do
    if answers; then
      echo "app answers after $(( $(date +%s) - t )) s"; return 0
    fi
    sleep 2
  done
  echo "the app never answered on its CLI socket"; return 1
}

case "${1:-}" in
  start) start_app ;;
  kill) stop_app KILL ;;
  stop) stop_app TERM ;;
  docker-restart)
    if ! limit 300 docker desktop restart > /dev/null 2>&1; then
      echo "docker desktop restart refused; restarting Docker.app"
      limit 60 osascript -e "quit app \"$(basename "$DOCKER_APP" .app)\"" || pkill -f "$DOCKER_APP" || true
      wait_docker_gone || pkill -9 -f "$DOCKER_APP" || true
      sleep 3; open "$DOCKER_APP"
    fi
    wait_docker ;;
  docker-stop)
    limit 120 docker desktop stop > /dev/null 2>&1 || limit 60 osascript -e "quit app \"$(basename "$DOCKER_APP" .app)\"" || pkill -f "$DOCKER_APP" || true
    wait_docker_gone ;;
  docker-start)
    limit 120 docker desktop start > /dev/null 2>&1 || open "$DOCKER_APP"
    wait_docker ;;
  # The nearest thing to a laptop's sleep here: Docker's Linux machine is gone at once, without a clean stop.
  vm-kill)
    P=$(pgrep -f 'com.docker.virtualization|com.docker.hyperkit|qemu-system' || true)
    [ -n "$P" ] || { echo "no Docker VM process found"; exit 1; }
    ps -o pid=,comm= -p $(echo $P | tr ' ' ',') | cut -c1-100
    kill -9 $P; echo "vm kill exit $?" ;;
  *) echo "unknown verb ${1:-}"; exit 2 ;;
esac
