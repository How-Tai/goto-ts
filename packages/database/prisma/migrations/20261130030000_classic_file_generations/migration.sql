-- Legacy paths remain readable until a classic ZIP/PDF is replaced.
ALTER TABLE problem ADD COLUMN "classicRevision" VARCHAR(32),
  ADD COLUMN "testcaseGeneration" VARCHAR(32),
  ADD COLUMN "statementGeneration" VARCHAR(32);
ALTER TABLE "otogWorkerMemoryReservation" ADD COLUMN "problemId" INTEGER,
  ADD COLUMN "testcaseGeneration" VARCHAR(32);
