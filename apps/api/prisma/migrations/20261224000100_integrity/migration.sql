-- Rules that must hold even if application code is wrong.

-- 1. Append-only tables
CREATE FUNCTION reject_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only: % rejected', TG_TABLE_NAME, TG_OP USING ERRCODE = 'integrity_constraint_violation';
END $$;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['AuditLog','TransactionEvent','Approval','ComplianceCheck','BalanceSnapshot','JournalEntry','JournalLine']
  LOOP
    EXECUTE format('CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_mutation()', t);
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation()', t);
  END LOOP;
END $$;

-- 2. Transactions
ALTER TABLE "Transaction"
  ADD CONSTRAINT amount_positive CHECK ("amount" > 0),
  ADD CONSTRAINT approvals_minimum CHECK ("requiredApprovals" >= 1),
  ADD CONSTRAINT settled_needs_evidence CHECK (
    "status" NOT IN ('SETTLED','RECONCILED')
    OR ("settlementEvidence" IS NOT NULL AND "settledAt" IS NOT NULL AND "providerRef" IS NOT NULL)),
  ADD CONSTRAINT reconciled_needs_time CHECK ("status" <> 'RECONCILED' OR "reconciledAt" IS NOT NULL);

-- What was approved cannot be edited, and rows cannot be deleted.
CREATE FUNCTION protect_transaction() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Transactions cannot be deleted' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  IF (NEW."amount", NEW."asset", NEW."targetAsset", NEW."sourceAccountId", NEW."destinationAccountId", NEW."counterpartyId",
      NEW."destination", NEW."organizationId", NEW."initiatedById", NEW."reference", NEW."idempotencyKey", NEW."requestHash", NEW."kind")
     IS DISTINCT FROM
     (OLD."amount", OLD."asset", OLD."targetAsset", OLD."sourceAccountId", OLD."destinationAccountId", OLD."counterpartyId",
      OLD."destination", OLD."organizationId", OLD."initiatedById", OLD."reference", OLD."idempotencyKey", OLD."requestHash", OLD."kind")
  THEN
    RAISE EXCEPTION 'Transaction terms are immutable' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  -- Leaving PENDING_APPROVAL for AUTHORIZED requires the quorum to exist.
  IF NEW."status" = 'AUTHORIZED' AND OLD."status" <> 'AUTHORIZED' AND
     (SELECT count(*) FROM "Approval" a WHERE a."transactionId" = NEW."id" AND a."approved") < NEW."requiredApprovals"
  THEN
    RAISE EXCEPTION 'Approval quorum not met' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER protect_transaction BEFORE UPDATE OR DELETE ON "Transaction" FOR EACH ROW EXECUTE FUNCTION protect_transaction();

-- 3. Separation of duties
CREATE FUNCTION reject_self_approval() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."approved" AND EXISTS (SELECT 1 FROM "Transaction" t WHERE t."id" = NEW."transactionId" AND t."initiatedById" = NEW."userId") THEN
    RAISE EXCEPTION 'Initiator cannot approve' USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER no_self_approval BEFORE INSERT ON "Approval" FOR EACH ROW EXECUTE FUNCTION reject_self_approval();

-- 4. Ledger balances at commit
CREATE FUNCTION check_journal_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "JournalLine" WHERE "entryId" = NEW."entryId" GROUP BY "asset" HAVING sum("amount") <> 0) THEN
    RAISE EXCEPTION 'Journal entry % does not balance', NEW."entryId" USING ERRCODE = 'integrity_constraint_violation';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_balanced AFTER INSERT ON "JournalLine" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION check_journal_balanced();

-- 5. Users belong to exactly one population
ALTER TABLE "User" ADD CONSTRAINT user_population CHECK (
  ("role" IN ('PLATFORM_ADMIN','PLATFORM_COMPLIANCE')) = ("organizationId" IS NULL));
ALTER TABLE "BeneficialOwner" ADD CONSTRAINT owner_percent CHECK ("ownershipPercent" BETWEEN 0 AND 100);
