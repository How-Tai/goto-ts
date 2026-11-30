-- New bridge, ordered before the unchanged seven-independent-graders migration.
-- Prisma also applies this previously missing migration on already-upgraded DBs.
-- Stop dedicated compiler processes and drain all compiler work before running.
BEGIN;
LOCK TABLE "otogCompilerState" IN ACCESS EXCLUSIVE MODE;
DO $retire$
BEGIN
  -- Already-upgraded installations must have no dedicated compiler rows. Do
  -- not inspect worker 7 reservations there: those belong to a real grader.
  IF EXISTS (SELECT 1 FROM "_prisma_migrations"
    WHERE migration_name='20261030090000_seven_independent_graders'
      AND finished_at IS NOT NULL AND rolled_back_at IS NULL) THEN
    IF NOT EXISTS (SELECT 1 FROM "otogWorkerState" WHERE "workerId"=7)
      OR EXISTS (SELECT 1 FROM "otogCompilerState")
      OR EXISTS (SELECT 1 FROM "otogWorkerJob" WHERE "workerId">7)
      OR EXISTS (SELECT 1 FROM "otogWorkerMemoryReservation" WHERE "workerId">7)
      OR EXISTS (SELECT 1 FROM "otogCompiledArtifact") THEN
      RAISE EXCEPTION 'Inconsistent retired compiler state; reconcile manually';
    END IF;
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM "otogWorkerState" WHERE "workerId"=7) THEN
    RAISE EXCEPTION 'Unverified seven-grader schema; reconcile migration history manually';
  END IF;
  IF EXISTS (SELECT 1 FROM "otogCompilerState" WHERE enabled)
    OR EXISTS (SELECT 1 FROM "otogWorkerJob" WHERE "workerId">=7)
    OR EXISTS (SELECT 1 FROM "otogWorkerMemoryReservation" WHERE "workerId">=7)
    OR EXISTS (SELECT 1 FROM "otogCompiledArtifact") THEN
    RAISE EXCEPTION 'Stop dedicated compilers, disable all slots, and drain their leases, memory reservations and staged artifacts before migration';
  END IF;
  DELETE FROM "otogCompilerState";
END
$retire$;
COMMIT;
