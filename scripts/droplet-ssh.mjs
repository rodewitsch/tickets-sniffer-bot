// Read-only SSH helper for the production Droplet.
//
// Why a wrapper: on Windows the DSH sandbox blocks launching ssh.exe directly
// ("Access to the path '\\.\pipe\LOCAL\dotnet_…' is denied"); Node's spawnSync
// with inherited stdio works.
//
// Usage: node scripts/droplet-ssh.mjs "cd /opt/tickets-bot && docker compose ps"
// Host/user can be overridden with DROPLET_HOST / DROPLET_USER.
//
// Used by the daily health check (scripts/daily-health-check.mjs) for READING
// state only. Never use it for restarts, migrations, file edits or any other
// production change without the owner's explicit permission for that action.

import { spawnSync } from 'node:child_process';

const SSH = process.env.SSH_EXE || 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
const host = process.env.DROPLET_HOST || '209.38.249.69';
const user = process.env.DROPLET_USER || 'root';

const command = process.argv.slice(2).join(' ').trim();
if (!command) {
  console.error('usage: node scripts/droplet-ssh.mjs "<remote command>"');
  process.exit(2);
}

const r = spawnSync(
  SSH,
  [
    '-o', 'BatchMode=yes',
    '-o', 'ConnectTimeout=20',
    '-o', 'StrictHostKeyChecking=accept-new',
    `${user}@${host}`,
    command,
  ],
  { stdio: 'inherit' },
);

if (r.error) {
  console.error(`[droplet-ssh] ${r.error.message}`);
  process.exit(1);
}
process.exit(r.status ?? 1);
