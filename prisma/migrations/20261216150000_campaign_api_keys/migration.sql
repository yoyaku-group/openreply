-- CreateTable
CREATE TABLE "CampaignApiKey" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "prefix" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "CampaignApiKey_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CampaignApiKeyAudit" (
    "id" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "path" TEXT NOT NULL,
    "automationId" TEXT,
    "outcome" TEXT NOT NULL,
    "reason" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CampaignApiKeyAudit_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CampaignApiKey_keyHash_key" ON "CampaignApiKey"("keyHash");

-- CreateIndex
CREATE INDEX "CampaignApiKey_workspaceId_userId_idx" ON "CampaignApiKey"("workspaceId", "userId");

-- CreateIndex
CREATE INDEX "CampaignApiKeyAudit_keyId_createdAt_idx" ON "CampaignApiKeyAudit"("keyId", "createdAt");

-- CreateIndex
CREATE INDEX "CampaignApiKeyAudit_workspaceId_createdAt_idx" ON "CampaignApiKeyAudit"("workspaceId", "createdAt");

-- AddForeignKey
ALTER TABLE "CampaignApiKeyAudit" ADD CONSTRAINT "CampaignApiKeyAudit_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "CampaignApiKey"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

