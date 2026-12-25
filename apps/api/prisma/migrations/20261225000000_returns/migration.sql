-- A payment the bank sent back after it had settled. The constraint that uses the new value is in the next migration,
-- because PostgreSQL cannot use a new enum value in the transaction that adds it.
ALTER TYPE "TransactionStatus" ADD VALUE 'RETURNED';
ALTER TABLE "Transaction" ADD COLUMN "returnEvidence" JSONB, ADD COLUMN "returnedAt" TIMESTAMPTZ(3);

-- One settlement entry and at most one return entry per transaction.
CREATE TYPE "JournalKind" AS ENUM ('SETTLEMENT', 'RETURN');
ALTER TABLE "JournalEntry" ADD COLUMN "kind" "JournalKind" NOT NULL DEFAULT 'SETTLEMENT';
DROP INDEX "JournalEntry_transactionId_key";
CREATE UNIQUE INDEX "JournalEntry_transactionId_kind_key" ON "JournalEntry"("transactionId", "kind");
