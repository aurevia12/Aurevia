CREATE TYPE "WalletOperationType" AS ENUM (
    'TRANSFER',
    'BILL_PAYMENT',
    'MERCHANT_CHECKOUT',
    'SUBSCRIPTION_PAYMENT',
    'SCHEDULED_PAYMENT',
    'REFUND',
    'REVERSAL',
    'ADMIN_PAYOUT'
);

CREATE TYPE "WalletOperationStatus" AS ENUM ('COMPLETED', 'FAILED', 'REVERSED');
CREATE TYPE "WalletPayeeType" AS ENUM ('MERCHANT', 'BILLER');
CREATE TYPE "WalletScheduleFrequency" AS ENUM ('DAILY', 'WEEKLY', 'MONTHLY');

CREATE TABLE "WalletPayee" (
    "id" TEXT NOT NULL,
    "code" VARCHAR(64) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "type" "WalletPayeeType" NOT NULL,
    "countryCode" VARCHAR(2) NOT NULL,
    "currencies" TEXT[] NOT NULL DEFAULT ARRAY['USD']::TEXT[],
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WalletPayee_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WalletPayee_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "WalletPayee_code_valid" CHECK ("code" ~ '^[A-Z0-9_-]{2,64}$'),
    CONSTRAINT "WalletPayee_country_valid" CHECK ("countryCode" ~ '^[A-Z]{2}$'),
    CONSTRAINT "WalletPayee_currencies_valid" CHECK (cardinality("currencies") > 0)
);

CREATE TABLE "WalletPolicy" (
    "id" TEXT NOT NULL,
    "accountMode" "AccountMode" NOT NULL,
    "operationType" "WalletOperationType" NOT NULL,
    "currency" VARCHAR(8) NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "minimumAmount" DECIMAL(30,10) NOT NULL DEFAULT 0.01,
    "maximumAmount" DECIMAL(30,10) NOT NULL DEFAULT 1000000,
    "dailyLimit" DECIMAL(30,10) NOT NULL DEFAULT 1000000,
    "fixedFee" DECIMAL(30,10) NOT NULL DEFAULT 0,
    "feePercent" DECIMAL(7,4) NOT NULL DEFAULT 0,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WalletPolicy_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WalletPolicy_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "WalletPolicy_currency_valid" CHECK ("currency" ~ '^[A-Z]{3}$'),
    CONSTRAINT "WalletPolicy_amounts_valid" CHECK (
        "minimumAmount" > 0 AND
        "maximumAmount" >= "minimumAmount" AND
        "dailyLimit" >= "maximumAmount" AND
        "fixedFee" >= 0 AND
        "feePercent" >= 0 AND "feePercent" <= 100
    )
);

CREATE TABLE "WalletSchedule" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "counterpartyUserId" TEXT,
    "payeeId" TEXT,
    "accountMode" "AccountMode" NOT NULL,
    "type" "WalletOperationType" NOT NULL,
    "frequency" "WalletScheduleFrequency" NOT NULL,
    "amount" DECIMAL(30,10) NOT NULL,
    "currency" VARCHAR(8) NOT NULL,
    "fixedFee" DECIMAL(30,10) NOT NULL DEFAULT 0,
    "feePercent" DECIMAL(7,4) NOT NULL DEFAULT 0,
    "idempotencyKey" VARCHAR(180) NOT NULL,
    "description" VARCHAR(180) NOT NULL,
    "nextRunAt" TIMESTAMP(3) NOT NULL,
    "endsAt" TIMESTAMP(3),
    "maximumRuns" INTEGER,
    "runCount" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "lastExecutedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "WalletSchedule_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WalletSchedule_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "WalletSchedule_counterpartyUserId_fkey" FOREIGN KEY ("counterpartyUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "WalletSchedule_payeeId_fkey" FOREIGN KEY ("payeeId") REFERENCES "WalletPayee"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "WalletSchedule_amount_valid" CHECK ("amount" > 0),
    CONSTRAINT "WalletSchedule_currency_valid" CHECK ("currency" ~ '^[A-Z]{3}$'),
    CONSTRAINT "WalletSchedule_target_valid" CHECK (
        ("counterpartyUserId" IS NOT NULL AND "payeeId" IS NULL)
        OR ("counterpartyUserId" IS NULL AND "payeeId" IS NOT NULL)
    ),
    CONSTRAINT "WalletSchedule_type_valid" CHECK ("type" IN ('SUBSCRIPTION_PAYMENT', 'SCHEDULED_PAYMENT')),
    CONSTRAINT "WalletSchedule_run_limits_valid" CHECK (
        "maximumRuns" IS NULL OR "maximumRuns" > 0
    ),
    CONSTRAINT "WalletSchedule_fee_valid" CHECK ("fixedFee" >= 0 AND "feePercent" >= 0 AND "feePercent" <= 100)
);

CREATE TABLE "WalletOperation" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "counterpartyUserId" TEXT,
    "payeeId" TEXT,
    "accountMode" "AccountMode" NOT NULL,
    "type" "WalletOperationType" NOT NULL,
    "status" "WalletOperationStatus" NOT NULL DEFAULT 'COMPLETED',
    "amount" DECIMAL(30,10) NOT NULL,
    "feeAmount" DECIMAL(30,10) NOT NULL DEFAULT 0,
    "currency" VARCHAR(8) NOT NULL,
    "reference" VARCHAR(120) NOT NULL,
    "idempotencyKey" VARCHAR(180) NOT NULL,
    "description" VARCHAR(300) NOT NULL,
    "failureCode" VARCHAR(64),
    "ledgerTransactionId" TEXT,
    "reversalOfId" TEXT,
    "scheduleId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WalletOperation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "WalletOperation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "WalletOperation_counterpartyUserId_fkey" FOREIGN KEY ("counterpartyUserId") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "WalletOperation_payeeId_fkey" FOREIGN KEY ("payeeId") REFERENCES "WalletPayee"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "WalletOperation_ledgerTransactionId_fkey" FOREIGN KEY ("ledgerTransactionId") REFERENCES "LedgerTransaction"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "WalletOperation_reversalOfId_fkey" FOREIGN KEY ("reversalOfId") REFERENCES "WalletOperation"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "WalletOperation_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "WalletSchedule"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT "WalletOperation_amount_valid" CHECK ("amount" > 0 AND "feeAmount" >= 0),
    CONSTRAINT "WalletOperation_currency_valid" CHECK ("currency" ~ '^[A-Z]{3}$'),
    CONSTRAINT "WalletOperation_reference_valid" CHECK (length("reference") > 0 AND length("idempotencyKey") > 0)
);

CREATE UNIQUE INDEX "WalletPayee_code_key" ON "WalletPayee"("code");
CREATE INDEX "WalletPayee_type_countryCode_active_idx" ON "WalletPayee"("type", "countryCode", "active");
CREATE UNIQUE INDEX "WalletPolicy_accountMode_operationType_currency_key" ON "WalletPolicy"("accountMode", "operationType", "currency");
CREATE INDEX "WalletPolicy_enabled_accountMode_currency_idx" ON "WalletPolicy"("enabled", "accountMode", "currency");
CREATE INDEX "WalletSchedule_active_nextRunAt_idx" ON "WalletSchedule"("active", "nextRunAt");
CREATE INDEX "WalletSchedule_userId_accountMode_active_nextRunAt_idx" ON "WalletSchedule"("userId", "accountMode", "active", "nextRunAt");
CREATE INDEX "WalletSchedule_payeeId_active_idx" ON "WalletSchedule"("payeeId", "active");
CREATE UNIQUE INDEX "WalletSchedule_idempotencyKey_key" ON "WalletSchedule"("idempotencyKey");
CREATE UNIQUE INDEX "WalletOperation_reference_key" ON "WalletOperation"("reference");
CREATE UNIQUE INDEX "WalletOperation_idempotencyKey_key" ON "WalletOperation"("idempotencyKey");
CREATE UNIQUE INDEX "WalletOperation_ledgerTransactionId_key" ON "WalletOperation"("ledgerTransactionId");
CREATE UNIQUE INDEX "WalletOperation_reversalOfId_key" ON "WalletOperation"("reversalOfId");
CREATE INDEX "WalletOperation_userId_accountMode_createdAt_idx" ON "WalletOperation"("userId", "accountMode", "createdAt");
CREATE INDEX "WalletOperation_counterpartyUserId_accountMode_createdAt_idx" ON "WalletOperation"("counterpartyUserId", "accountMode", "createdAt");
CREATE INDEX "WalletOperation_payeeId_status_createdAt_idx" ON "WalletOperation"("payeeId", "status", "createdAt");
CREATE INDEX "WalletOperation_accountMode_type_status_createdAt_idx" ON "WalletOperation"("accountMode", "type", "status", "createdAt");
CREATE INDEX "WalletOperation_scheduleId_createdAt_idx" ON "WalletOperation"("scheduleId", "createdAt");

ALTER TABLE "WalletPayee" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WalletPolicy" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WalletSchedule" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "WalletOperation" ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE "WalletPayee", "WalletPolicy", "WalletSchedule", "WalletOperation" FROM PUBLIC, anon, authenticated;
