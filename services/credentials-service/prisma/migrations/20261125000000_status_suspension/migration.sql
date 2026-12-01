-- C2: suspension and reinstatement.
-- A credential can now be SUSPENDED (reversible). Its suspension bit lives in a
-- separate list (statusPurpose "suspension"), so reinstating can never touch a
-- revocation bit. Existing rows keep NULL suspension columns: they were issued
-- without a suspension entry and cannot be suspended.

ALTER TYPE "VCStatus" ADD VALUE 'SUSPENDED';

ALTER TABLE "VerifiableCredentials"
  ADD COLUMN "suspensionListCredential" TEXT,
  ADD COLUMN "suspensionListIndex" INTEGER,
  ADD COLUMN "suspensionListSynced" BOOLEAN NOT NULL DEFAULT true;

-- One current list per issuer AND purpose.
ALTER TABLE "RevocationLists" ADD COLUMN "purpose" TEXT NOT NULL DEFAULT 'revocation';
ALTER TABLE "RevocationLists" DROP CONSTRAINT "RevocationLists_pkey";
ALTER TABLE "RevocationLists" ADD CONSTRAINT "RevocationLists_pkey" PRIMARY KEY ("issuer", "purpose");

-- Who changed a credential's state, when and why.
CREATE TABLE "CredentialStatusEvents" (
    "id" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "fromStatus" TEXT NOT NULL,
    "toStatus" TEXT NOT NULL,
    "actor" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CredentialStatusEvents_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CredentialStatusEvents_credentialId_createdAt_idx" ON "CredentialStatusEvents"("credentialId", "createdAt");
