#!/bin/bash
# Deploy rw-xstream: pull main from GitHub, build the image (npm runs only inside the
# Docker build container, never on the host), restart the container, check health.
# Usage: ssh root@ct.klajdi.net /root/rw-xstream-docker/deploy.sh
set -euo pipefail
exec 9>/run/rw-xstream-deploy.lock
flock -n 9 || { echo "another deploy is running"; exit 1; }

SRC=/root/rw-xstream
APP=/root/rw-xstream-docker

cd "$SRC"
old=$(git rev-parse --short HEAD)
GIT_TERMINAL_PROMPT=0 git fetch --quiet origin main
git reset --quiet --hard origin/main
new=$(git rev-parse --short HEAD)
echo "== source: $old -> $new  $(git log -1 --format=%s)"

echo "== building image"
docker build --quiet -t rw-xstream:latest . >/dev/null

echo "== restarting"
cd "$APP"
docker compose up -d 2>&1 | tail -1

for i in $(seq 1 30); do
  s=$(docker inspect -f "{{.State.Health.Status}}" rw-xstream 2>/dev/null || echo missing)
  [ "$s" = healthy ] && break
  sleep 2
done
echo "== container: $s"
docker image prune -f >/dev/null
[ "$s" = healthy ] || { docker logs --tail 30 rw-xstream; exit 1; }
echo "== deployed $new"
