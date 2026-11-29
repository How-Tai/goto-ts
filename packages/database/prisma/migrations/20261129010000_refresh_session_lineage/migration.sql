ALTER TABLE "refreshToken"
  ADD COLUMN "sessionId" VARCHAR(255),
  ADD COLUMN "successorId" VARCHAR(255),
  ADD COLUMN "rotatedAt" TIMESTAMPTZ(6);
CREATE INDEX "refreshToken_userId_sessionId_idx" ON "refreshToken"("userId", "sessionId");
