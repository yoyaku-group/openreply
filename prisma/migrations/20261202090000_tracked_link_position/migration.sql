-- A campaign DM can offer up to three links: primary, secondary and third.
-- Which one is which was implicit in `createdAt` order, which cannot survive
-- deleting the secondary link while the third one stays (the third would
-- silently move up to second and inherit the secondary's label on the next
-- edit). The position becomes explicit.
--
-- Additive and forward-only: one nullable column, no default, no backfill, so
-- every existing row keeps its current meaning and reading is unchanged. A
-- NULL position is read as "legacy link, take its `createdAt` rank"; the
-- campaign routes always write it from now on.

ALTER TABLE "TrackedLink" ADD COLUMN "position" INTEGER;

-- One row per button slot: two concurrent edits that both try to add the same
-- missing slot can no longer both succeed, so a campaign never ends up with
-- two links claiming one button (the extra row would otherwise be sent as a
-- surplus button the campaign never showed). NULLs are unaffected — PostgreSQL
-- treats them as distinct, so legacy rows keep coexisting exactly as they do.
CREATE UNIQUE INDEX "TrackedLink_automationId_position_key"
  ON "TrackedLink" ("automationId", "position");
