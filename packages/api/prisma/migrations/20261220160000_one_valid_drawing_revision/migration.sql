-- A drawing has one valid revision: the one named by "currentRevisionId".
-- Until now a revision uploaded as "issued for construction" left the one
-- before it marked as valid too. Those are superseded. Data only; a drawing
-- that names no valid revision is left as it is.
UPDATE "drawing_revisions" r
SET "status" = 'superseded', "updatedAt" = now() AT TIME ZONE 'UTC'
FROM "drawings" d
WHERE r."drawingId" = d."id"
  AND d."currentRevisionId" IS NOT NULL
  AND r."id" <> d."currentRevisionId"
  AND r."status" = 'issued_for_construction';
