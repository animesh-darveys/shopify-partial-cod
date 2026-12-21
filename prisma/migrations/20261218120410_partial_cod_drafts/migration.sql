-- CreateTable
CREATE TABLE "PartialCodDraft" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "shop" TEXT NOT NULL,
    "sessionKey" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "draftOrderId" TEXT NOT NULL,
    "draftOrderName" TEXT NOT NULL,
    "invoiceUrl" TEXT NOT NULL,
    "currency" TEXT NOT NULL,
    "total" TEXT NOT NULL,
    "advance" TEXT NOT NULL,
    "remaining" TEXT NOT NULL,
    "advancePercentage" INTEGER NOT NULL,
    "shippingIncluded" BOOLEAN NOT NULL DEFAULT false,
    "orderId" TEXT,
    "expiresAt" DATETIME NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "PartialCodLock" (
    "shop" TEXT NOT NULL,
    "sessionKey" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    "expiresAt" DATETIME NOT NULL,

    PRIMARY KEY ("shop", "sessionKey")
);

-- CreateIndex
CREATE UNIQUE INDEX "PartialCodDraft_draftOrderId_key" ON "PartialCodDraft"("draftOrderId");

-- CreateIndex
CREATE INDEX "PartialCodDraft_shop_sessionKey_status_idx" ON "PartialCodDraft"("shop", "sessionKey", "status");
