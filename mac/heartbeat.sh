#!/bin/bash
# heartbeat.sh : once a minute, the state of this Mac and of Docker Desktop, encrypted, as one file of the run's release.
# GitHub shows no log of a step that is still running, and a frozen runner never sends one.
set -uo pipefail
limit() { perl "$(dirname "$0")/limit.pl" "$@"; }   # hard kill: docker ignores SIGALRM
B="$RUNNER_TEMP/heartbeat"; mkdir -p "$B"
L="$HOME/Library/Containers/com.docker.docker/Data/log"
while true; do
  {
    echo "===== $(date -u +%FT%TZ) $(uptime)"
    limit 10 vm_stat | head -8; limit 10 df -h / | tail -1; limit 10 sysctl vm.swapusage
    limit 15 ps -Arco pid,pcpu,rss,etime,state,comm | head -16
    echo "--- docker"; limit 15 docker version --format '{{.Server.Version}}' 2>&1; echo "docker version exit $?"
    limit 15 docker desktop status 2>&1 | head -5
    for f in "$L"/host/*.log "$L"/vm/*.log; do [ -f "$f" ] && { echo "--- ${f##*/}"; tail -15 "$f" | cut -c1-300; }; done
  } > "$B/last.txt" 2>&1
  cat "$B/last.txt" >> "$B/all.txt"; tail -c 3000000 "$B/all.txt" > "$B/heartbeat.txt"
  tar czf - -C "$B" heartbeat.txt | openssl cms -encrypt -binary -aes256 -outform DER -out "$B/heartbeat.cms" mac/backup-cert.pem \
    && limit 45 gh release upload "run-$GITHUB_RUN_ID" "$B/heartbeat.cms" --clobber > /dev/null 2>&1 || echo "$(date -u +%T) upload failed" >> "$B/errors.txt"
  sleep 60
done
