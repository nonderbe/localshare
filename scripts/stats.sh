#!/usr/bin/env bash
# Usage stats for one day, read from data/stats.db on the server over SSH.
#
#   scripts/stats.sh              # today (Belgian time)
#   scripts/stats.sh 2026-12-15   # a given day
#
# Days run midnight to midnight, Europe/Brussels. Visitors are distinct hashed
# IPs. Needs the `localshare` SSH host (see CLAUDE.md) and GNU date.
set -euo pipefail

DAY="${1:-$(TZ=Europe/Brussels date +%F)}"
START_MS=$(( $(TZ=Europe/Brussels date -d "$DAY 00:00" +%s) * 1000 ))

ssh localshare "cd /root/local-share.com/localshare && node --no-warnings - '$DAY' '$START_MS'" <<'EOF'
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync('data/stats.db', { readOnly: true });
const [day, startArg] = process.argv.slice(2);
const DAY_MS = 864e5;
const start = Number(startArg);
const end = start + DAY_MS;

const visitors = (a, b) => db.prepare(
  'SELECT count(DISTINCT ip_hash) v, count(*) c FROM connections WHERE connected_at >= ? AND connected_at < ?'
).get(a, b);

const today = visitors(start, end);
console.log(`Stats for ${day} (Europe/Brussels)\n`);
console.log(`Unique visitors: ${today.v}`);
console.log(`Connections:     ${today.c}`);

const shares = db.prepare(`SELECT
  (SELECT count(*) FROM file_shares WHERE shared_at >= ? AND shared_at < ?) f,
  (SELECT count(*) FROM text_shares WHERE shared_at >= ? AND shared_at < ?) t`
).get(start, end, start, end);
console.log(`File shares:     ${shares.f}`);
console.log(`Text shares:     ${shares.t}`);

console.log('\nTop countries (unique visitors):');
const countries = db.prepare(`SELECT coalesce(country, '??') country, count(DISTINCT ip_hash) v
  FROM connections WHERE connected_at >= ? AND connected_at < ?
  GROUP BY country ORDER BY v DESC LIMIT 8`).all(start, end);
for (const { country, v } of countries) console.log(`  ${country}  ${v}`);

console.log('\nPrevious 7 days (unique visitors):');
for (let d = 1; d <= 7; d++) {
  const a = start - d * DAY_MS;
  // toISOString is UTC; Brussels midnight is 22:00/23:00 UTC the day before, so add 12h.
  const label = new Date(a + 12 * 3600e3).toISOString().slice(0, 10);
  console.log(`  ${label}  ${visitors(a, a + DAY_MS).v}`);
}
EOF
