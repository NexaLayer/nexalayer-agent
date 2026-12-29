#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
port=$((50000 + RANDOM % 10000))
initdb -D "$work/db" -U localtest --auth=trust -E UTF8 --no-locale >/dev/null
pg_ctl -D "$work/db" -l "$work/log" -o "-p $port -h '' -k $work" start
trap 'pg_ctl -D "$work/db" stop; rm -rf -- "$work"' EXIT
export DATABASE_URL="postgresql://localtest@localhost:$port/postgres?host=$work"
export JWT_SECRET=$(openssl rand -hex 32) ENCRYPTION_KEY=$(openssl rand -hex 32) BACKEND_BASE_URL=http://localhost:9999 BACKEND_ADMIN_USERNAME=test BACKEND_ADMIN_PASSWORD=test
export NEXALAYER_STATIC_PROFIT=1.2 RESEND_API_KEY=test RESEND_FROM_EMAIL=test@example.org
npx prisma migrate deploy |tail -3
node tests/renewal/check.cjs
