-- Keep the avatar mutation identity even when no active image exists.
CREATE TABLE "otogAvatarMutation" (
  "userId" integer PRIMARY KEY REFERENCES "user"("id") ON DELETE CASCADE,
  revision text NOT NULL
);

-- Track prospective uploads and retired pointers independently of account rows.
CREATE TABLE "otogAvatarRetirement" (
  "cloudName" text NOT NULL,
  "publicId" text NOT NULL,
  "dueAt" timestamptz NOT NULL DEFAULT now(),
  "activationDeadline" timestamptz,
  PRIMARY KEY ("cloudName", "publicId")
);
CREATE INDEX "otogAvatarRetirement_cloudName_dueAt_idx" ON "otogAvatarRetirement" ("cloudName", "dueAt");

CREATE FUNCTION otog_retire_avatar() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD."publicId" = NEW."publicId" AND OLD."cloudName" = NEW."cloudName" THEN
      RETURN NEW;
    END IF;
  END IF;
  INSERT INTO "otogAvatarRetirement" ("cloudName","publicId")
  VALUES (OLD."cloudName", OLD."publicId")
  ON CONFLICT ("cloudName","publicId") DO NOTHING;
  RETURN OLD;
END
$$;

CREATE TRIGGER otog_avatar_retirement
AFTER UPDATE OR DELETE ON "otogUserAvatar"
FOR EACH ROW EXECUTE FUNCTION otog_retire_avatar();

-- Explicit grants for the deployed restricted API role. The trigger runs
-- with invoker rights, so pointer writes also need retirement-table access.
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='otog_api_runtime') THEN
    GRANT SELECT, INSERT, UPDATE, DELETE ON "otogAvatarRetirement","otogAvatarMutation" TO otog_api_runtime;
    GRANT SELECT, INSERT, UPDATE, DELETE ON "otogUserAvatar" TO otog_api_runtime;
  END IF;
END $$;
