-- A status history is read oldest first. createdAt only has millisecond precision, so two
-- changes in the same millisecond tied and came back in the order of their random ids.
-- seq is assigned on insert and breaks those ties in the order the changes happened.
ALTER TABLE "CredentialStatusEvents" ADD COLUMN "seq" SERIAL NOT NULL;
