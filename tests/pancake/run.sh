#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
work=$(mktemp -d)
export NL_TEST_PORT=$(( 50000 + RANDOM % 10000 ))
initdb -D "$work/db" -U localtest --auth=trust -E UTF8 --no-locale > /dev/null
pg_ctl -D "$work/db" -l "$work/log" -o "-p $NL_TEST_PORT -h 127.0.0.1 -k $work" start
trap 'pg_ctl -D "$work/db" stop; rm -rf -- "$work"' EXIT
db() { psql -XqAt -h "$work" -p "$NL_TEST_PORT" -U localtest -d postgres -v ON_ERROR_STOP=1 "$@"; }
db -v mode=test -f tests/pancake/fixture.sql -f ops/pancake-ledger.sql
node tests/pancake/checkout.cjs
test "$(db -c 'select balance from users where id=3')" = '70.00'
test "$(db -c 'select balance from users where id=2')" = '70.00'
test "$(db -c 'select balance from users where id=1')" = '0'
test "$(db -c 'select count(*) from transactions')" = 2
test "$(db -c 'select refunded from nl_pay.orders')" = '4.00'
test "$(db -c 'select count(*) from nl_pay.events')" = 4
echo 'Ledger assertions passed'
