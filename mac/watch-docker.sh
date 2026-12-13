#!/bin/bash
# Independent of the app: every 3 s, does the engine answer, and how many Docker processes run?
while true; do
  E=$(curl -s -m 2 --unix-socket /var/run/docker.sock http://localhost/_ping || true)
  echo "$(date -u +%T) engine=${E:-none} vm=$(pgrep -f com.docker.virtualization | wc -l | tr -d ' ') backend=$(pgrep -f com.docker.backend | wc -l | tr -d ' ')"
  sleep 3
done
