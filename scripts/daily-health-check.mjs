// Read-only daily health check of the production service (Droplet).
//
// Runs ONE SSH session with a bundled bash script that:
//   • shows docker compose status + restart counts + container health
//   • checks disk space
//   • calls GET /health inside the bot container and through Caddy (HTTPS)
//   • prints suspicious lines and the tail of bot/cron/web logs for the last 24h
//   • asks the bot's own AI-report script (DeepSeek) for a fresh diagnostics review
//
// Nothing here changes production state: no restarts, no migrations, no
// edits, no cache warmups. DeepSeek is called from inside the bot container
// via scripts/try-ai-report.mjs (does not send anything to Telegram).
//
// Usage: node scripts/daily-health-check.mjs [--no-ai]
//   --no-ai  skip the DeepSeek request (faster, no tokens spent)
// For ad-hoc read-only commands: node scripts/droplet-ssh.mjs "<command>"

import { spawnSync } from 'node:child_process';

const SSH = process.env.SSH_EXE || 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
const host = process.env.DROPLET_HOST || '209.38.249.69';
const user = process.env.DROPLET_USER || 'root';
const skipAi = process.argv.includes('--no-ai');

const remote = String.raw`
set -u
cd /opt/tickets-bot || exit 1

echo '===== containers ====='
docker compose ps

echo
echo '===== container state ====='
for c in tickets-bot tickets-bot-cron tickets-bot-web; do
  docker inspect -f '{{.Name}} status={{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}} restarts={{.RestartCount}} started={{.State.StartedAt}}' "$c" 2>/dev/null || echo "$c: inspect failed"
done

echo
echo '===== disk ====='
df -h /

echo
echo '===== health (inside bot) ====='
docker exec tickets-bot node -e "fetch('http://127.0.0.1:8080/health').then(async r=>{console.log('HTTP',r.status,await r.text())}).catch(e=>{console.log('ERR',e.message);process.exit(1)})"

echo
echo '===== health (https via caddy) ====='
DOMAIN=$(docker exec tickets-bot-web printenv TICKET_DOMAIN 2>/dev/null)
echo "domain=$DOMAIN"
curl -sS -m 20 -w '\nHTTP %{http_code}\n' "https://$DOMAIN/health" || true

echo
echo '===== logs: suspicious lines, last 24h ====='
# Drop the normal "failed":0 / "failing":false fields from check.summary lines
# so only real error-ish lines remain.
docker compose logs --since 24h --no-color 2>/dev/null \
  | grep -Ei 'error|exception|unhandled|\bwarn\b|\bfail(ed|ing|ure)?\b|\b50[23]\b|stale|watchdog' \
  | grep -Evi '"failed":0|"failing":false|HTTP/[23] skipped because it requires TLS|failed to sufficiently increase receive buffer size' \
  | tail -n 80 || true

echo
echo '===== logs: tail per service, last 24h ====='
for s in bot cron web; do
  echo "--- $s ---"
  docker compose logs --since 24h --no-color --tail=15 "$s" 2>/dev/null || true
done

echo
if [ "$SKIP_AI" = "1" ]; then
  echo '===== ai report: skipped (--no-ai) ====='
else
  echo '===== ai report env ====='
  docker exec tickets-bot sh -c 'if [ -n "$DEEPSEEK_API_KEY" ]; then echo "DEEPSEEK_API_KEY=set"; else echo "DEEPSEEK_API_KEY=missing"; fi'

  echo
  echo '===== ai report (fresh) ====='
  timeout 90 docker compose exec -T bot node scripts/try-ai-report.mjs 2>&1 || echo '(ai report failed or timed out)'
fi
`;

const encoded = Buffer.from(remote, 'utf8').toString('base64');
const r = spawnSync(
  SSH,
  [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=20',
    '-o', 'StrictHostKeyChecking=accept-new',
    `${user}@${host}`,
    `echo '${encoded}' | base64 -d | SKIP_AI=${skipAi ? 1 : 0} bash`,
  ],
  { stdio: 'inherit' },
);

if (r.error) {
  console.error(`[daily-health-check] ${r.error.message}`);
  process.exit(1);
}
process.exit(r.status ?? 1);
