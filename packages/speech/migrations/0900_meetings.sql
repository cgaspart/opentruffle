-- Speech + meetings (Chunk 8, range 0900–0999). Extends the core `meetings` table (0001) with the
-- live-session state, and stores uploaded audio chunks and transcript segments.

ALTER TABLE meetings ADD COLUMN calendar_event_id TEXT;
-- Container of the uploaded chunks ('webm' | 'ogg' | 'wav'), fixed by the first chunk.
ALTER TABLE meetings ADD COLUMN container TEXT;
-- Next chunk seq to process; chunks below it are decoded and transcribed.
ALTER TABLE meetings ADD COLUMN next_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meetings ADD COLUMN last_audio_at INTEGER;
ALTER TABLE meetings ADD COLUMN summary_run_id TEXT;
-- Main-thread node announcing the finished notes (once the summary run ends).
ALTER TABLE meetings ADD COLUMN main_node_id INTEGER;

CREATE INDEX meetings_open ON meetings(ended_at, started_at);

-- Raw audio chunks as uploaded (`POST /meetings/:id/audio?seq=`). Kept until the meeting ends and its
-- recording is stored, so a restart can rebuild the decoder state by replaying them.
CREATE TABLE meeting_chunks(
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY(meeting_id, seq)
);

-- Live transcript. Times are ms from the start of the recording; node_id is the meeting-thread
-- transcript node the segment was published in (NULL while pending).
CREATE TABLE meeting_segments(
  meeting_id TEXT NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  idx INTEGER NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  text TEXT NOT NULL,
  speaker TEXT,
  node_id INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY(meeting_id, idx)
);
