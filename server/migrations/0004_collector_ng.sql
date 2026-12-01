-- Player exclusions are shared across the two clock modes, not raw game deduplication.
CREATE TABLE collector_ng (
  source TEXT NOT NULL REFERENCES collector_settings(source),
  player_key TEXT NOT NULL,
  player TEXT NOT NULL,
  mode INTEGER NOT NULL CHECK (mode IN (1,5)),
  stage TEXT NOT NULL CHECK (stage IN ('history','game')),
  game_id TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (source, player_key)
) WITHOUT ROWID;
CREATE INDEX collector_ng_recent ON collector_ng(source,created_at DESC,player_key);
