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
