CREATE TABLE collector_settings (
  source TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  rank_from INTEGER NOT NULL DEFAULT 1 CHECK (rank_from >= 1),
  rank_to INTEGER NOT NULL DEFAULT 500 CHECK (rank_to BETWEEN rank_from AND 10000),
  one_min INTEGER NOT NULL DEFAULT 1 CHECK (one_min IN (0, 1)),
  five_min INTEGER NOT NULL DEFAULT 1 CHECK (five_min IN (0, 1)),
  interval_min INTEGER NOT NULL DEFAULT 5 CHECK (interval_min BETWEEN 1 AND 1440),
  CHECK (one_min + five_min > 0)
);
CREATE TABLE collector_state (
  source TEXT PRIMARY KEY REFERENCES collector_settings(source),
  lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
  manual_after INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER, last_mode INTEGER, quota_day TEXT, steps INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0, count_day TEXT, day_total INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE collector_cursors (
  source TEXT NOT NULL REFERENCES collector_settings(source),
  mode INTEGER NOT NULL CHECK (mode IN (1, 5)),
  position TEXT NOT NULL CHECK (json_valid(position)),
  PRIMARY KEY (source, mode)
);
CREATE TABLE raw_games (
  seq INTEGER PRIMARY KEY, source TEXT NOT NULL, source_game_id TEXT NOT NULL,
  mode INTEGER NOT NULL CHECK (mode IN (1, 5)), player TEXT NOT NULL, rank INTEGER NOT NULL,
  fetched_at INTEGER NOT NULL, raw_json TEXT NOT NULL CHECK (json_valid(raw_json))
);
CREATE TABLE collector_logs (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL,
  trigger_kind TEXT NOT NULL, mode INTEGER NOT NULL, stage TEXT NOT NULL, outcome TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE TABLE uploads (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, size INTEGER NOT NULL CHECK (size > 0),
  received INTEGER NOT NULL DEFAULT 0, parts INTEGER NOT NULL DEFAULT 0,
  records INTEGER NOT NULL DEFAULT 0, chain TEXT NOT NULL,
  created_at INTEGER NOT NULL, published_at INTEGER
);
CREATE TABLE upload_parts (
  upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  offset INTEGER NOT NULL, size INTEGER NOT NULL, digest TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (upload_id, offset)
);
INSERT INTO collector_settings (source) VALUES ('quest');
INSERT INTO collector_state (source) VALUES ('quest');
