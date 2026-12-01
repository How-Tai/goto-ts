-- Run as a database administrator before the first Prisma deploy.
-- Do not overwrite existing passwords, memberships, or login capabilities.
-- Fresh roles are deliberately NOLOGIN; provision authentication separately.
DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='otog_api_runtime') THEN
    CREATE ROLE otog_api_runtime NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='otog_grader_runtime') THEN
    CREATE ROLE otog_grader_runtime NOLOGIN;
  END IF;
END
$roles$;
