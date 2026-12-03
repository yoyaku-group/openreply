CREATE TABLE "PaydayReservationReview" (
  "id" TEXT PRIMARY KEY,
  "workspaceId" TEXT NOT NULL,
  "instagramAccountId" TEXT NOT NULL REFERENCES "InstagramAccount"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "recipientId" TEXT NOT NULL,
  "version" INTEGER NOT NULL CHECK ("version" > 0),
  "outcome" TEXT NOT NULL CHECK ("outcome" IN ('KEEP','RELEASE','ALREADY_PURCHASED','PENDING','UNREACHABLE')),
  "evidenceKind" TEXT NOT NULL,
  "evidenceId" TEXT,
  "reviewRevision" TEXT NOT NULL,
  "actorId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PaydayReservationReview_source_check" CHECK (
    ("outcome" = 'PENDING' AND "evidenceKind" = 'operator_pending' AND "evidenceId" IS NULL)
    OR ("outcome" = 'UNREACHABLE' AND "evidenceKind" = 'reachability_snapshot' AND length("evidenceId") > 0 AND "evidenceId" IS NOT NULL)
    OR ("outcome" IN ('KEEP','RELEASE','ALREADY_PURCHASED') AND "evidenceKind" = 'instagram_inbound' AND length("evidenceId") > 0 AND "evidenceId" IS NOT NULL)
  )
);
CREATE UNIQUE INDEX "PaydayReservationReview_instagramAccountId_recipientId_vers_key"
  ON "PaydayReservationReview" ("instagramAccountId", "recipientId", "version");
CREATE INDEX "PaydayReservationReview_workspaceId_instagramAccountId_idx"
  ON "PaydayReservationReview" ("workspaceId", "instagramAccountId");
