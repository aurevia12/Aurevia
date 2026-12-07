CREATE TYPE "Day2ReplayStatus" AS ENUM ('WAITING', 'RUNNING', 'COMPLETED');
CREATE TYPE "Day2OrderStatus" AS ENUM ('FILLED');

CREATE TABLE "Day2ReplayControl" (
  "id" INTEGER NOT NULL DEFAULT 1,
  "currentSessionId" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Day2ReplayControl_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Day2ReplaySession" (
  "id" TEXT NOT NULL,
  "historicalStartAt" TIMESTAMP(3) NOT NULL,
  "historicalEndAt" TIMESTAMP(3) NOT NULL,
  "replayStartedAt" TIMESTAMP(3),
  "status" "Day2ReplayStatus" NOT NULL DEFAULT 'WAITING',
  "completedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Day2ReplaySession_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Day2MarketDataset" (
  "id" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "instrumentId" TEXT NOT NULL,
  "symbol" TEXT NOT NULL,
  "assetType" TEXT NOT NULL,
  "currency" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "exchange" TEXT,
  "takerFee" DECIMAL(10,6) NOT NULL,
  "historicalStartAt" TIMESTAMP(3) NOT NULL,
  "historicalEndAt" TIMESTAMP(3) NOT NULL,
  "retrievedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "firstCandleAt" TIMESTAMP(3) NOT NULL,
  "lastCandleAt" TIMESTAMP(3) NOT NULL,
  "candleCount" INTEGER NOT NULL,
  "gapCount" INTEGER NOT NULL DEFAULT 0,
  "datasetHash" CHAR(64) NOT NULL,
  "candles" JSONB NOT NULL,
  CONSTRAINT "Day2MarketDataset_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Day2Account" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "startingBalance" DECIMAL(30,10) NOT NULL,
  "cashBalance" DECIMAL(30,10) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Day2Account_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Day2Order" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "datasetId" TEXT NOT NULL,
  "instrumentId" TEXT NOT NULL,
  "side" "OrderSide" NOT NULL,
  "status" "Day2OrderStatus" NOT NULL DEFAULT 'FILLED',
  "quantity" DECIMAL(30,10) NOT NULL,
  "fillPrice" DECIMAL(30,10) NOT NULL,
  "fee" DECIMAL(30,10) NOT NULL,
  "allocatedEntryFees" DECIMAL(30,10) NOT NULL DEFAULT 0,
  "realizedPnl" DECIMAL(30,10) NOT NULL DEFAULT 0,
  "percentageReturn" DECIMAL(20,10),
  "candleOpenedAt" TIMESTAMP(3) NOT NULL,
  "historicalAt" TIMESTAMP(3) NOT NULL,
  "dataSource" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "Day2Order_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "Day2Position" (
  "id" TEXT NOT NULL,
  "userId" TEXT NOT NULL,
  "sessionId" TEXT NOT NULL,
  "datasetId" TEXT NOT NULL,
  "instrumentId" TEXT NOT NULL,
  "quantity" DECIMAL(30,10) NOT NULL,
  "entryPrice" DECIMAL(30,10) NOT NULL,
  "entryFeesRemaining" DECIMAL(30,10) NOT NULL DEFAULT 0,
  "realizedPnl" DECIMAL(30,10) NOT NULL DEFAULT 0,
  "status" "PositionStatus" NOT NULL DEFAULT 'OPEN',
  "openedAt" TIMESTAMP(3) NOT NULL,
  "closedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Day2Position_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Day2ReplayControl_currentSessionId_key" ON "Day2ReplayControl"("currentSessionId");
CREATE INDEX "Day2ReplaySession_status_createdAt_idx" ON "Day2ReplaySession"("status", "createdAt");
CREATE UNIQUE INDEX "Day2MarketDataset_sessionId_instrumentId_key" ON "Day2MarketDataset"("sessionId", "instrumentId");
CREATE INDEX "Day2MarketDataset_instrumentId_idx" ON "Day2MarketDataset"("instrumentId");
CREATE INDEX "Day2MarketDataset_sessionId_symbol_idx" ON "Day2MarketDataset"("sessionId", "symbol");
CREATE UNIQUE INDEX "Day2Account_userId_sessionId_key" ON "Day2Account"("userId", "sessionId");
CREATE INDEX "Day2Account_sessionId_idx" ON "Day2Account"("sessionId");
CREATE UNIQUE INDEX "Day2Order_idempotencyKey_key" ON "Day2Order"("idempotencyKey");
CREATE INDEX "Day2Order_userId_sessionId_createdAt_idx" ON "Day2Order"("userId", "sessionId", "createdAt");
CREATE INDEX "Day2Order_datasetId_idx" ON "Day2Order"("datasetId");
CREATE INDEX "Day2Order_instrumentId_idx" ON "Day2Order"("instrumentId");
CREATE INDEX "Day2Position_userId_sessionId_status_idx" ON "Day2Position"("userId", "sessionId", "status");
CREATE INDEX "Day2Position_datasetId_idx" ON "Day2Position"("datasetId");
CREATE INDEX "Day2Position_instrumentId_idx" ON "Day2Position"("instrumentId");

ALTER TABLE "Day2ReplayControl"
  ADD CONSTRAINT "Day2ReplayControl_currentSessionId_fkey"
  FOREIGN KEY ("currentSessionId") REFERENCES "Day2ReplaySession"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Day2MarketDataset"
  ADD CONSTRAINT "Day2MarketDataset_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "Day2ReplaySession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Day2MarketDataset"
  ADD CONSTRAINT "Day2MarketDataset_instrumentId_fkey"
  FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Day2Account"
  ADD CONSTRAINT "Day2Account_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Day2Account"
  ADD CONSTRAINT "Day2Account_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "Day2ReplaySession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Day2Order"
  ADD CONSTRAINT "Day2Order_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Day2Order"
  ADD CONSTRAINT "Day2Order_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "Day2ReplaySession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Day2Order"
  ADD CONSTRAINT "Day2Order_userId_sessionId_fkey"
  FOREIGN KEY ("userId", "sessionId") REFERENCES "Day2Account"("userId", "sessionId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Day2Order"
  ADD CONSTRAINT "Day2Order_datasetId_fkey"
  FOREIGN KEY ("datasetId") REFERENCES "Day2MarketDataset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Day2Order"
  ADD CONSTRAINT "Day2Order_instrumentId_fkey"
  FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Day2Position"
  ADD CONSTRAINT "Day2Position_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Day2Position"
  ADD CONSTRAINT "Day2Position_sessionId_fkey"
  FOREIGN KEY ("sessionId") REFERENCES "Day2ReplaySession"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Day2Position"
  ADD CONSTRAINT "Day2Position_userId_sessionId_fkey"
  FOREIGN KEY ("userId", "sessionId") REFERENCES "Day2Account"("userId", "sessionId") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Day2Position"
  ADD CONSTRAINT "Day2Position_datasetId_fkey"
  FOREIGN KEY ("datasetId") REFERENCES "Day2MarketDataset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Day2Position"
  ADD CONSTRAINT "Day2Position_instrumentId_fkey"
  FOREIGN KEY ("instrumentId") REFERENCES "Instrument"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "Day2ReplayControl" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Day2ReplaySession" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Day2MarketDataset" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Day2Account" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Day2Order" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Day2Position" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE
  "Day2ReplayControl", "Day2ReplaySession", "Day2MarketDataset",
  "Day2Account", "Day2Order", "Day2Position"
FROM PUBLIC;

DO $$
BEGIN
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
        EXECUTE 'REVOKE ALL ON TABLE "Day2ReplayControl", "Day2ReplaySession", "Day2MarketDataset", "Day2Account", "Day2Order", "Day2Position" FROM anon';
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
        EXECUTE 'REVOKE ALL ON TABLE "Day2ReplayControl", "Day2ReplaySession", "Day2MarketDataset", "Day2Account", "Day2Order", "Day2Position" FROM authenticated';
    END IF;
END
$$;
