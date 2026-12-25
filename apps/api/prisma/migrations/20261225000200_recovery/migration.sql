-- One-time links that let staff restore access for someone who lost a password or authenticator.
ALTER TABLE "User" ADD COLUMN "recoveryTokenHash" TEXT, ADD COLUMN "recoveryExpiresAt" TIMESTAMPTZ(3), ADD COLUMN "recoveredAt" TIMESTAMPTZ(3);
CREATE UNIQUE INDEX "User_recoveryTokenHash_key" ON "User"("recoveryTokenHash");
