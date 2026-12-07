CREATE TYPE "CryptoDepositAddressStatus" AS ENUM ('ACTIVE', 'INACTIVE');
CREATE TYPE "CryptoDepositStatus" AS ENUM (
  'SUBMITTED',
  'PENDING_VERIFICATION',
  'CONFIRMING',
  'VERIFIED',
  'CREDITED',
  'REJECTED',
  'FAILED',
  'MANUAL_REVIEW'
);

CREATE TABLE "CryptoDepositAddress" (
  "id" TEXT NOT NULL,
  "asset" VARCHAR(16) NOT NULL,
  "network" VARCHAR(32) NOT NULL,
  "address" VARCHAR(512) NOT NULL,
  "memo" VARCHAR(128),
  "displayName" VARCHAR(120) NOT NULL,
  "instructions" VARCHAR(1000) NOT NULL,
  "minimumAmount" DECIMAL(30,10) NOT NULL DEFAULT 0,
  "requiredConfirmations" INTEGER NOT NULL DEFAULT 1,
  "uniqueMemoRequired" BOOLEAN NOT NULL DEFAULT false,
  "status" "CryptoDepositAddressStatus" NOT NULL DEFAULT 'ACTIVE',
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CryptoDepositAddress_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CryptoDepositAddress_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "CryptoDepositAddress_asset_network_valid" CHECK (
    ("asset" = 'BTC' AND "network" = 'Bitcoin') OR
    ("asset" = 'ETH' AND "network" IN ('Ethereum', 'BNB Smart Chain', 'Polygon')) OR
    ("asset" IN ('USDT', 'USDC') AND "network" IN ('Ethereum', 'TRON', 'BNB Smart Chain', 'Polygon'))
  ),
  CONSTRAINT "CryptoDepositAddress_amount_valid" CHECK ("minimumAmount" >= 0),
  CONSTRAINT "CryptoDepositAddress_confirmations_valid" CHECK ("requiredConfirmations" BETWEEN 1 AND 1000)
);

CREATE TABLE "CryptoDeposit" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "addressId" TEXT NOT NULL,
  "asset" VARCHAR(16) NOT NULL,
  "network" VARCHAR(32) NOT NULL,
  "receivingAddress" VARCHAR(512) NOT NULL,
  "memo" VARCHAR(128),
  "submittedMemo" VARCHAR(128),
  "amount" DECIMAL(30,10) NOT NULL,
  "intendedUsdAmount" DECIMAL(30,10),
  "creditedUsdAmount" DECIMAL(30,10),
  "feeUsdAmount" DECIMAL(30,10),
  "feePercent" DECIMAL(7,4),
  "transactionHash" VARCHAR(256),
  "confirmations" INTEGER NOT NULL DEFAULT 0,
  "requiredConfirmations" INTEGER NOT NULL DEFAULT 1,
  "status" "CryptoDepositStatus" NOT NULL DEFAULT 'SUBMITTED',
  "idempotencyKey" VARCHAR(180) NOT NULL,
  "userNote" VARCHAR(500),
  "adminNote" VARCHAR(500),
  "approvalInitiatedById" TEXT,
  "reviewedById" TEXT,
  "creditedById" TEXT,
  "ledgerTransactionId" TEXT,
  "submittedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "verifiedAt" TIMESTAMP(3),
  "creditedAt" TIMESTAMP(3),
  "rejectedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "CryptoDeposit_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "CryptoDeposit_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "CryptoDeposit_addressId_fkey" FOREIGN KEY ("addressId") REFERENCES "CryptoDepositAddress"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "CryptoDeposit_approvalInitiatedById_fkey" FOREIGN KEY ("approvalInitiatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "CryptoDeposit_reviewedById_fkey" FOREIGN KEY ("reviewedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "CryptoDeposit_creditedById_fkey" FOREIGN KEY ("creditedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "CryptoDeposit_ledgerTransactionId_fkey" FOREIGN KEY ("ledgerTransactionId") REFERENCES "LedgerTransaction"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT "CryptoDeposit_amount_valid" CHECK ("amount" > 0),
  CONSTRAINT "CryptoDeposit_confirmations_valid" CHECK ("confirmations" >= 0 AND "requiredConfirmations" BETWEEN 1 AND 1000)
);

CREATE UNIQUE INDEX "CryptoDepositAddress_asset_network_address_key" ON "CryptoDepositAddress"("asset", "network", "address");
CREATE INDEX "CryptoDepositAddress_asset_network_status_idx" ON "CryptoDepositAddress"("asset", "network", "status");
CREATE INDEX "CryptoDepositAddress_status_createdAt_idx" ON "CryptoDepositAddress"("status", "createdAt");
CREATE UNIQUE INDEX "CryptoDeposit_idempotencyKey_key" ON "CryptoDeposit"("idempotencyKey");
CREATE UNIQUE INDEX "CryptoDeposit_transactionHash_key" ON "CryptoDeposit"("transactionHash");
CREATE UNIQUE INDEX "CryptoDeposit_ledgerTransactionId_key" ON "CryptoDeposit"("ledgerTransactionId");
CREATE INDEX "CryptoDeposit_userId_status_createdAt_idx" ON "CryptoDeposit"("userId", "status", "createdAt");
CREATE INDEX "CryptoDeposit_addressId_status_createdAt_idx" ON "CryptoDeposit"("addressId", "status", "createdAt");
CREATE INDEX "CryptoDeposit_status_createdAt_idx" ON "CryptoDeposit"("status", "createdAt");

ALTER TABLE "CryptoDepositAddress" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "CryptoDeposit" ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE "CryptoDepositAddress", "CryptoDeposit" FROM PUBLIC, anon, authenticated;
