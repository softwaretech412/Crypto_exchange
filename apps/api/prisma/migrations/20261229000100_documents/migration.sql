-- CreateEnum
CREATE TYPE "DocumentSubject" AS ENUM ('OWNER', 'FUNDS');

-- CreateTable
CREATE TABLE "Document" (
    "id" UUID NOT NULL,
    "organizationId" UUID NOT NULL,
    "subject" "DocumentSubject" NOT NULL,
    "subjectId" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "content" BYTEA NOT NULL,
    "uploadedById" UUID NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Document_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Document_organizationId_subject_subjectId_idx" ON "Document"("organizationId", "subject", "subjectId");

-- AddForeignKey
ALTER TABLE "Document" ADD CONSTRAINT "Document_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Evidence that a decision was based on cannot be swapped or removed afterwards.
CREATE TRIGGER append_only BEFORE UPDATE OR DELETE ON "Document" FOR EACH ROW EXECUTE FUNCTION reject_mutation();
CREATE TRIGGER no_truncate BEFORE TRUNCATE ON "Document" FOR EACH STATEMENT EXECUTE FUNCTION reject_mutation();
