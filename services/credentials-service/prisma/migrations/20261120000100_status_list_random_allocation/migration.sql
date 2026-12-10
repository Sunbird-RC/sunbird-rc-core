-- Format and size of the issuer's current status list. Existing rows are
-- RevocationList2020 lists of 100000 bits, which the defaults describe.
ALTER TABLE "RevocationLists" ADD COLUMN "latestListFormat" TEXT NOT NULL DEFAULT 'RevocationList2020';
ALTER TABLE "RevocationLists" ADD COLUMN "latestListLength" INTEGER NOT NULL DEFAULT 100000;

-- Reserved (list, index) pairs for random index allocation.
CREATE TABLE "StatusListAllocations" (
    "listId" TEXT NOT NULL,
    "idx" INTEGER NOT NULL,

    CONSTRAINT "StatusListAllocations_pkey" PRIMARY KEY ("listId","idx")
);
