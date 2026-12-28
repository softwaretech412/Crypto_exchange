-- Alerts can now be about money that arrived, not only about payments.
-- AlterTable
ALTER TABLE "ComplianceAlert" ADD COLUMN "depositId" UUID,
ALTER COLUMN "transactionId" DROP NOT NULL;

-- CreateIndex
CREATE INDEX "ComplianceAlert_depositId_idx" ON "ComplianceAlert"("depositId");

-- AddForeignKey
ALTER TABLE "ComplianceAlert" ADD CONSTRAINT "ComplianceAlert_depositId_fkey" FOREIGN KEY ("depositId") REFERENCES "Deposit"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- An alert is always about exactly one movement of money.
ALTER TABLE "ComplianceAlert" ADD CONSTRAINT alert_one_subject CHECK (("transactionId" IS NULL) <> ("depositId" IS NULL));
