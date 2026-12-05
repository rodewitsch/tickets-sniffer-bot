#!/bin/sh
# Автоочистка диска Droplet. Запускается по cron на СЕРВЕРЕ (не в контейнере):
#   /opt/tickets-bot/auto-deploy.sh   (см. docs/SERVER_GUIDE.md)
#
# ПОЧЕМУ. Корень 8.7 ГБ заполняется самим деплоем: GitHub Actions присылает
# готовый образ, `docker load` создаёт из него тег `tickets-bot:latest`, а
# предыдущий образ становится <none> (dangling). За 30 суток набралось 69 образов
# и 3 ГБ мусора — `/` упирался в 93–100 %, `docker cp`/`scp` падали с
# «no space left on device». Ручной `docker image prune` лечил симптом, но
# мусор копился заново за дни. Поэтому чистка — регулярная и автоматическая.
#
# Правила:
#   • удаляем только dangling (<none>) образы — это в точности предыдущие версии
#     после каждого деплоя; тег `tickets-bot:latest` и `caddy:2-alpine` не трогаем;
#   • образ, который используется ЗАПУЩЕННЫМ контейнером, не удаляется вообще
#     (docker это гарантирует), поэтому текущий бот чистку переживает;
#   • кэш сборки чистим: на сервере ничего не собирается (`docker compose up`
#     только использует готовый образ), кэш — чистый мусор.
set -eu

echo "[$(date -u +%FT%TZ)] auto-deploy: clean start, before: $(df -h / | awk 'NR==2 {print $4}') free"

if docker image prune -f >/dev/null 2>&1; then
  echo "[$(date -u +%FT%TZ)] auto-deploy: dangling images pruned"
else
  echo "[$(date -u +%FT%TZ)] auto-deploy: WARN image prune failed" >&2
fi

if docker builder prune -a -f >/dev/null 2>&1; then
  echo "[$(date -u +%FT%TZ)] auto-deploy: builder cache pruned"
else
  echo "[$(date -u +%FT%TZ)] auto-deploy: WARN builder prune failed" >&2
fi

# Аварийный режим: если диск всё же почти полон (ничего не собралось, чужой
# мусор), снимаем ВСЕ неиспользуемые образы, включая шаблоны с тегами.
# Запущенные контейнеры это не затрагивает.
USED_PCT=$(df / | awk 'NR==2 {gsub(/%/,"",$5); print $5}')
if [ "${USED_PCT:-0}" -ge 90 ]; then
  echo "[$(date -u +%FT%TZ)] auto-deploy: root at ${USED_PCT}% — emergency prune -a"
  docker image prune -a -f >/dev/null 2>&1 || true
fi

echo "[$(date -u +%FT%TZ)] auto-deploy: clean done, after: $(df -h / | awk 'NR==2 {print $4}') free (${USED_PCT:-?}% used)"
