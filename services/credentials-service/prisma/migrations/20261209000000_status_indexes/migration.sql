-- The sync worker looks for credentials whose list change is still pending (statusListSynced or
-- suspensionListSynced = false), and the status list token endpoint and the reconcile job look up
-- the credentials on one list by list id and status. None of these columns had an index, so each
-- of those queries read the whole table.
CREATE INDEX "VerifiableCredentials_statusListSynced_idx" ON "VerifiableCredentials"("statusListSynced");
CREATE INDEX "VerifiableCredentials_suspensionListSynced_idx" ON "VerifiableCredentials"("suspensionListSynced");
CREATE INDEX "VerifiableCredentials_statusListCredential_status_idx" ON "VerifiableCredentials"("statusListCredential", "status");
CREATE INDEX "VerifiableCredentials_suspensionListCredential_idx" ON "VerifiableCredentials"("suspensionListCredential");
