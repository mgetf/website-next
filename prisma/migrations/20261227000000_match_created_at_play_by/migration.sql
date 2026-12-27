-- When a match was created, and the time a playoff match has to be played by.
--
-- created_at is added without a default first, so existing rows are not all
-- stamped with the time this migration runs. They are backfilled from the
-- earliest trace each match left at creation: its map-ban session (made in the
-- same transaction as the match) and its "match created" Discord messages.
-- Matches with neither stay NULL, meaning "unknown".

ALTER TABLE "matches" ADD COLUMN "created_at" TIMESTAMP(3);
ALTER TABLE "matches" ADD COLUMN "play_by" TIMESTAMP(3);

UPDATE "matches" AS m
SET "created_at" = src.first_seen
FROM (
  SELECT match_id, MIN(seen_at) AS first_seen
  FROM (
    SELECT "match_id", "started_at" AS seen_at
    FROM "match_map_bans"
    WHERE "match_id" IS NOT NULL
    UNION ALL
    SELECT split_part("dedupe_key", ':', 2)::INTEGER, "created_at"
    FROM "outbox_events"
    WHERE "kind" = 'playoff.match_created'
      AND "dedupe_key" ~ '^playoff\.match_created:[0-9]+:'
  ) AS traces
  GROUP BY match_id
) AS src
WHERE src.match_id = m."id";

-- Unplayed bracket matches get the 5 day window from when they were created.
UPDATE "matches" AS m
SET "play_by" = m."created_at" + INTERVAL '5 days'
FROM "playoff_slots" AS s
WHERE s."match_id" = m."id"
  AND m."status" = 'UNPLAYED'
  AND m."created_at" IS NOT NULL;

ALTER TABLE "matches" ALTER COLUMN "created_at" SET DEFAULT CURRENT_TIMESTAMP;

CREATE INDEX "matches_play_by_idx" ON "matches"("play_by");
