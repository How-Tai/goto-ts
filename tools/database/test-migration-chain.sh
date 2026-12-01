#!/usr/bin/env bash
set -euo pipefail
# Refuse all non-disposable targets, even when this script is run manually.
case "$DATABASE_URL" in
  postgresql://test:test@127.0.0.1:5432/otog_test_migrations) ;;
  *) echo "A local disposable migration database is required" >&2; exit 1;;
esac
root="$(pwd)"
db="$DATABASE_URL"
prisma="$root/packages/database/node_modules/.bin/prisma"
dir="$root/packages/database/prisma"
bridge=20261030080000_retire_dedicated_compiler_slots
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
psql "$db" -v ON_ERROR_STOP=1 -f "$dir/bootstrap-roles.sql"
for schema in migration_fresh migration_upgrade migration_existing; do
  psql "$db" -v ON_ERROR_STOP=1 -c "CREATE SCHEMA $schema"
done
deploy() {
  DATABASE_URL="$db?schema=$1" node "$dir/deploy.cjs" "$2/schema.prisma"
}
stage() {
  rm -rf "$tmp/migrations"
  mkdir -p "$tmp/migrations"
  cp "$dir/schema.prisma" "$tmp/schema.prisma"
  cp "$dir/migrations/migration_lock.toml" "$tmp/migrations/"
  for source in "$dir"/migrations/*/; do
    name="$(basename "$source")"
    if [[ "$1" == pre && "$name" > "$bridge" || "$name" == "$bridge" ]]; then continue; fi
    cp -R "$source" "$tmp/migrations/"
  done
}
sql() { PGOPTIONS="-c search_path=$1" psql "$db" -v ON_ERROR_STOP=1 -Atc "$2"; }
check() {
  [[ "$(sql "$1" 'SELECT count(*) FROM "otogCompilerState"')" == 0 ]]
  [[ "$(sql "$1" 'SELECT count(*) FROM "otogWorkerState"')" == 7 ]]
  [[ "$(sql "$1" "SELECT count(*) FROM \"_prisma_migrations\" WHERE finished_at IS NULL AND rolled_back_at IS NULL")" == 0 ]]
  for privilege in SELECT INSERT UPDATE DELETE; do
    [[ "$(sql "$1" "SELECT has_table_privilege('otog_api_runtime','\"otogAvatarRetirement\"','$privilege')")" == t ]]
  done
  [[ "$(sql "$1" "SELECT has_column_privilege('otog_grader_runtime','\"cfRun\"','outcome','UPDATE')")" == t ]]
  DATABASE_URL="$db?schema=$1" "$prisma" migrate status --schema "$dir/schema.prisma"
}
deploy migration_fresh "$dir"
check migration_fresh
stage pre
deploy migration_upgrade "$tmp"
[[ "$(sql migration_upgrade 'SELECT count(*) FROM "otogCompilerState"')" == 10 ]]
# Verify the safety guard without deliberately leaving a failed Prisma
# history record: execute the bridge directly in a separate psql transaction.
sql migration_upgrade 'UPDATE "otogCompilerState" SET enabled=true WHERE "workerId"=7'
if PGOPTIONS="-c search_path=migration_upgrade" psql "$db" -v ON_ERROR_STOP=1 -f "$dir/migrations/$bridge/migration.sql"; then
  echo 'Bridge accepted enabled compiler state' >&2; exit 1
fi
[[ "$(sql migration_upgrade 'SELECT count(*) FROM "otogCompilerState"')" == 10 ]]
sql migration_upgrade 'UPDATE "otogCompilerState" SET enabled=false'
# Empty compiler-state rows do not prove the independent reservation is gone.
sql migration_upgrade 'DELETE FROM "otogCompilerState"; INSERT INTO "otogWorkerMemoryReservation" ("workerId","submissionId","reservedKiB") VALUES (7,987654,1048576)'
if PGOPTIONS="-c search_path=migration_upgrade" psql "$db" -v ON_ERROR_STOP=1 -f "$dir/migrations/$bridge/migration.sql"; then
  echo 'Bridge accepted orphan compiler reservation' >&2; exit 1
fi
[[ "$(sql migration_upgrade 'SELECT count(*) FROM "otogWorkerMemoryReservation" WHERE "workerId"=7')" == 1 ]]
sql migration_upgrade 'DELETE FROM "otogWorkerMemoryReservation" WHERE "workerId"=7'
deploy migration_upgrade "$dir"
check migration_upgrade
# Reproduce a manually drained legacy installation with the entire historical
# chain applied, but without the new bridge in its Prisma history.
deploy migration_existing "$tmp"
sql migration_existing 'DELETE FROM "otogCompilerState"'
stage old
deploy migration_existing "$tmp"
sql migration_existing 'INSERT INTO "otogWorkerMemoryReservation" ("workerId","submissionId","reservedKiB") VALUES (7,987654,1048576)'
deploy migration_existing "$dir"
check migration_existing
[[ "$(sql migration_existing 'SELECT count(*) FROM "otogWorkerMemoryReservation" WHERE "workerId"=7 AND "submissionId"=987654')" == 1 ]]
echo 'PASS: fresh migration, guarded pre-retirement upgrade, previously upgraded migration history, and restricted runtime grants'
