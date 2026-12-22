-- A VC 2.0 credentialSubject does not need an id, and may be an array of subjects. Nothing reads
-- subjectId back, so a credential without a single subject id stores NULL.
ALTER TABLE "VerifiableCredentials" ALTER COLUMN "subjectId" DROP NOT NULL;
