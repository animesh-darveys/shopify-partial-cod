-- Partial COD: order tracking columns (additive, nullable; no data changes).
ALTER TABLE "PartialCodDraft" ADD COLUMN "subtotal" TEXT;
ALTER TABLE "PartialCodDraft" ADD COLUMN "eligibleAmount" TEXT;
ALTER TABLE "PartialCodDraft" ADD COLUMN "shopCurrency" TEXT;
ALTER TABLE "PartialCodDraft" ADD COLUMN "orderName" TEXT;
ALTER TABLE "PartialCodDraft" ADD COLUMN "financialStatus" TEXT;
ALTER TABLE "PartialCodDraft" ADD COLUMN "orderTotal" TEXT;
ALTER TABLE "PartialCodDraft" ADD COLUMN "amountReceived" TEXT;
ALTER TABLE "PartialCodDraft" ADD COLUMN "amountOutstanding" TEXT;
ALTER TABLE "PartialCodDraft" ADD COLUMN "amountRefunded" TEXT;
ALTER TABLE "PartialCodDraft" ADD COLUMN "advanceVerified" BOOLEAN;
ALTER TABLE "PartialCodDraft" ADD COLUMN "balanceCollectedAt" DATETIME;
ALTER TABLE "PartialCodDraft" ADD COLUMN "cancelledAt" DATETIME;
ALTER TABLE "PartialCodDraft" ADD COLUMN "lastSyncedAt" DATETIME;

-- CreateIndex
CREATE INDEX "PartialCodDraft_shop_orderId_idx" ON "PartialCodDraft"("shop", "orderId");

-- CreateIndex
CREATE INDEX "PartialCodDraft_shop_status_expiresAt_idx" ON "PartialCodDraft"("shop", "status", "expiresAt");
