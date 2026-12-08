-- Notes-run bookkeeping for the speech.meeting_summary job (Chunk 8). The job owns the notes run:
-- it replaces a run that ends without notes (preempted on slot3, engine restart, error) up to a
-- limit, and the startup sweep re-enqueues the job for every meeting still 'pending'.

-- NULL (no notes wanted: no speech), 'pending', 'done' or 'failed' (gave up; the user was told).
ALTER TABLE meetings ADD COLUMN summary_status TEXT CHECK(summary_status IN ('pending', 'done', 'failed'));
-- Notes runs started so far for this meeting.
ALTER TABLE meetings ADD COLUMN summary_runs INTEGER NOT NULL DEFAULT 0;

UPDATE meetings SET summary_status = 'done' WHERE summary IS NOT NULL;
UPDATE meetings SET summary_status = 'pending', summary_runs = 1
  WHERE summary IS NULL AND summary_run_id IS NOT NULL;

CREATE INDEX meetings_summary_pending ON meetings(summary_status) WHERE summary_status = 'pending';
