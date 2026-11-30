-- Existing disabled workers have ambiguous history; preserve those pauses
-- until the administrator explicitly requests a new count or resumes them.
ALTER TABLE "otogWorkerState" ADD COLUMN "topologyPaused" boolean NOT NULL DEFAULT false;
ALTER TABLE "otogGraderAllocation" ADD COLUMN "effectiveCount" integer NOT NULL DEFAULT 0 CHECK ("effectiveCount" BETWEEN 0 AND 7);
DO $grants$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='otog_api_runtime') THEN
    GRANT SELECT ("effectiveCount"), UPDATE ("effectiveCount") ON "otogGraderAllocation" TO otog_api_runtime;
    GRANT SELECT ("topologyPaused"), UPDATE ("topologyPaused") ON "otogWorkerState" TO otog_api_runtime;
  END IF;
END $grants$;
