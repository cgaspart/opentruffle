-- 0501_moodboards.sql (M8, §1.3): mood boards built from saved images.
--
-- A mood board is a saved collage of image attachments, built from one sentence ("a mood board
-- for the autumn shoot") or as a by-product of filing images into a project. It lives here so it
-- outlasts its Home card (cards are curated and expire) and shows up on the Map as an item of its
-- own (`mb:<id>`). `board_key` dedupes: one board per project (`project:<entity id>`) and one per
-- normalised title otherwise (`title:<title>`), so asking again refreshes the same board.
CREATE TABLE map_moodboards(
  id TEXT PRIMARY KEY,
  board_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  query TEXT,
  -- JSON array of attachment ids (sha256), cover first.
  attachment_ids TEXT NOT NULL DEFAULT '[]',
  layout TEXT NOT NULL DEFAULT 'collage' CHECK(layout IN('grid','collage')),
  project_entity_id TEXT,
  -- The Home card that last showed this board (NULL once the card is gone or without a card store).
  card_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX map_moodboards_project ON map_moodboards(project_entity_id);
