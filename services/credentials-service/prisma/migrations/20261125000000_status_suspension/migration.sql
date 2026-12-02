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

-- Every state change, when and why. reasonCode comes from a fixed list per action
-- (UNSPECIFIED for the old DELETE route); note is optional free text.
CREATE TABLE "CredentialStatusEvents" (
    "id" TEXT NOT NULL,
    "credentialId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "fromStatus" TEXT NOT NULL,
    "toStatus" TEXT NOT NULL,
    "reasonCode" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CredentialStatusEvents_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "CredentialStatusEvents_credentialId_createdAt_idx" ON "CredentialStatusEvents"("credentialId", "createdAt");

-- The reason codes a caller may use for each action. The service checks a request
-- against the active rows, and the front end reads them from GET /credentials/status-reasons.
-- Add, rename or switch off a code by changing these rows; no deployment is needed.
-- History rows keep the code they were saved with, so there is no foreign key.
CREATE TABLE "StatusReasons" (
    "action" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "description" TEXT,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "sortOrder" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "StatusReasons_pkey" PRIMARY KEY ("action", "code")
);

INSERT INTO "StatusReasons" ("action", "code", "label", "description", "active", "sortOrder") VALUES
  ('REVOKE', 'ISSUED_IN_ERROR', 'Issued in error', 'The credential should never have been issued.', true, 10),
  ('REVOKE', 'FRAUD', 'Fraud', 'The credential was obtained or used fraudulently.', true, 20),
  ('REVOKE', 'CREDENTIAL_LOST_OR_STOLEN', 'Credential lost or stolen', 'The holder lost the credential or the device or key holding it.', true, 30),
  ('REVOKE', 'HOLDER_REQUEST', 'Requested by the holder', 'The holder asked for the credential to be revoked.', true, 40),
  ('REVOKE', 'NO_LONGER_ELIGIBLE', 'Holder no longer eligible', 'The holder no longer meets the conditions the credential certifies.', true, 50),
  ('REVOKE', 'OTHER', 'Other', 'None of the above. Explain in the note.', true, 60),
  ('SUSPEND', 'UNDER_INVESTIGATION', 'Under investigation', 'The credential is paused while a case is reviewed.', true, 10),
  ('SUSPEND', 'HOLDER_REQUEST', 'Requested by the holder', 'The holder asked for a temporary pause.', true, 20),
  ('SUSPEND', 'PENDING_DOCUMENTS', 'Pending documents', 'Documents are missing or being verified.', true, 30),
  ('SUSPEND', 'ADMINISTRATIVE_HOLD', 'Administrative hold', 'A temporary hold by the issuing organisation.', true, 40),
  ('SUSPEND', 'OTHER', 'Other', 'None of the above. Explain in the note.', true, 50),
  ('REINSTATE', 'INVESTIGATION_CLEARED', 'Investigation cleared', 'The review found no problem.', true, 10),
  ('REINSTATE', 'ISSUE_RESOLVED', 'Issue resolved', 'The reason for the suspension no longer applies.', true, 20),
  ('REINSTATE', 'HOLDER_REQUEST', 'Requested by the holder', 'The holder asked for the credential to be active again.', true, 30),
  ('REINSTATE', 'SUSPENDED_IN_ERROR', 'Suspended in error', 'The suspension should not have happened.', true, 40),
  ('REINSTATE', 'OTHER', 'Other', 'None of the above. Explain in the note.', true, 50);
