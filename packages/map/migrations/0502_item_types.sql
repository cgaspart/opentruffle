-- 0502_item_types.sql (M3, M8; shared MapItemType gained `moodboard`, `table` and `video`).
--
-- Earlier builds stored rich items under the older types: a mood board as an `image` item whose
-- id starts with `mb:`, a video as an `attachment`, a table-shaped document as a `document` (or
-- `attachment`) whose preview is a Markdown table. Retype the stored rows so the Map shows them
-- correctly before the next rebuild (which writes the new types itself).
UPDATE map_items SET item_type = 'moodboard' WHERE id LIKE 'mb:%';
UPDATE map_items SET item_type = 'video'
  WHERE item_type = 'attachment' AND item_id IN (SELECT id FROM attachments WHERE mime LIKE 'video/%');
UPDATE map_items SET item_type = 'table'
  WHERE item_type IN ('document', 'attachment') AND preview LIKE '|%' AND preview LIKE '%' || char(10) || '|%-%|%';
