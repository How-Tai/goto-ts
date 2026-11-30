-- Historical rows deliberately remain NULL: their original subtask identity
-- cannot be established from positional results alone.
ALTER TABLE "submissionResult" ADD COLUMN "scoringRevision" VARCHAR(64),
    ADD COLUMN "scoringMaxScore" INTEGER;
