ALTER TABLE collector_settings ADD COLUMN round_size INTEGER NOT NULL DEFAULT 20 CHECK (round_size BETWEEN 1 AND 600);
ALTER TABLE collector_state ADD COLUMN round_id TEXT;
ALTER TABLE collector_state ADD COLUMN round_trigger TEXT;
ALTER TABLE collector_state ADD COLUMN round_started_at INTEGER;
ALTER TABLE collector_state ADD COLUMN round_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE collector_state ADD COLUMN round_remaining INTEGER NOT NULL DEFAULT 0;
ALTER TABLE collector_state ADD COLUMN round_saved INTEGER NOT NULL DEFAULT 0;
ALTER TABLE collector_state ADD COLUMN queue_after INTEGER NOT NULL DEFAULT 0;
