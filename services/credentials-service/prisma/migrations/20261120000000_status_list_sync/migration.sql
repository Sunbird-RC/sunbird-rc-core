-- Tracks whether a revocation has reached the published status list.
-- Default true keeps every existing row unchanged.
ALTER TABLE "VerifiableCredentials" ADD COLUMN "statusListSynced" BOOLEAN NOT NULL DEFAULT true;

-- Credentials already revoked in the DB: re-apply their bit once (idempotent),
-- which repairs any earlier "DB says REVOKED but the list bit never flipped".
UPDATE "VerifiableCredentials"
SET "statusListSynced" = false
WHERE "status" = 'REVOKED' AND "statusListIndex" IS NOT NULL AND "statusListCredential" IS NOT NULL;
