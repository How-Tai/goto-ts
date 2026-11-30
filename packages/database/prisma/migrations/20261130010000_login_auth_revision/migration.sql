-- Every credential/role write invalidates earlier authentication proofs, even
-- if the role or username is subsequently restored. The trigger runs within
-- the same row-locking transaction as account updates and legacy upgrades.
ALTER TABLE "user" ADD COLUMN "authRevision" INTEGER NOT NULL DEFAULT 0;

CREATE FUNCTION otog_bump_auth_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW."authRevision" := OLD."authRevision" + 1;
  RETURN NEW;
END;
$$;

CREATE TRIGGER otog_auth_revision
BEFORE UPDATE OF username, password, role ON "user"
FOR EACH ROW EXECUTE FUNCTION otog_bump_auth_revision();
