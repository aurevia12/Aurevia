CREATE TYPE "BankBeneficiaryStatus" AS ENUM ('ACTIVE', 'REMOVED');
CREATE TYPE "BankingReviewStatus" AS ENUM ('PENDING', 'CLEARED', 'ESCALATED', 'CLOSED');

CREATE TABLE "BankBeneficiary" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "aureviaExchangeId" VARCHAR(40) NOT NULL,
  "nickname" VARCHAR(80) NOT NULL,
  "status" "BankBeneficiaryStatus" NOT NULL DEFAULT 'ACTIVE',
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BankBeneficiary_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BankBeneficiary_userId_aureviaExchangeId_key"
  ON "BankBeneficiary"("userId", "aureviaExchangeId");
CREATE INDEX "BankBeneficiary_userId_status_createdAt_idx"
  ON "BankBeneficiary"("userId", "status", "createdAt");

ALTER TABLE "BankBeneficiary"
  ADD CONSTRAINT "BankBeneficiary_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "BankingReview" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "reference" VARCHAR(120) NOT NULL,
  "amount" DECIMAL(30,10) NOT NULL,
  "currency" VARCHAR(8) NOT NULL,
  "operationType" "WalletOperationType" NOT NULL,
  "reason" VARCHAR(300) NOT NULL,
  "status" "BankingReviewStatus" NOT NULL DEFAULT 'PENDING',
  "reviewedById" TEXT,
  "reviewedAt" TIMESTAMP(3),
  "reviewNote" VARCHAR(500),
  "ledgerTransactionId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "BankingReview_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BankingReview_reference_key" ON "BankingReview"("reference");
CREATE INDEX "BankingReview_status_createdAt_idx" ON "BankingReview"("status", "createdAt");
CREATE INDEX "BankingReview_userId_status_createdAt_idx" ON "BankingReview"("userId", "status", "createdAt");
CREATE INDEX "BankingReview_ledgerTransactionId_idx" ON "BankingReview"("ledgerTransactionId");

ALTER TABLE "BankingReview"
  ADD CONSTRAINT "BankingReview_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id")
  ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "BankingReview"
  ADD CONSTRAINT "BankingReview_reviewedById_fkey"
  FOREIGN KEY ("reviewedById") REFERENCES "User"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
