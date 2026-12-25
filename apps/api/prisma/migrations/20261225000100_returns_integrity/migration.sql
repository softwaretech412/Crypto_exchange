-- Nothing is marked returned without the bank's evidence, and only something that had settled can be returned.
ALTER TABLE "Transaction" ADD CONSTRAINT returned_needs_evidence CHECK (
  "status" <> 'RETURNED' OR ("returnEvidence" IS NOT NULL AND "returnedAt" IS NOT NULL AND "settledAt" IS NOT NULL));
