-- Append-only sync sequence; pending rows never consume public sequence IDs.
CREATE TABLE games (
 seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
 mode INTEGER NOT NULL CHECK(mode IN (1,5)), date TEXT NOT NULL,
 black TEXT NOT NULL, white TEXT NOT NULL, br INTEGER NOT NULL, wr INTEGER NOT NULL,
 result INTEGER CHECK(result IN(-1,0,1)), result_source TEXT NOT NULL,
 moves TEXT NOT NULL, collected_at INTEGER NOT NULL
);
CREATE TABLE pending (
 id TEXT PRIMARY KEY, mode INTEGER NOT NULL, date TEXT NOT NULL,
 black TEXT NOT NULL, white TEXT NOT NULL, br INTEGER NOT NULL, wr INTEGER NOT NULL,
 result INTEGER, result_source TEXT NOT NULL, moves TEXT NOT NULL, collected_at INTEGER NOT NULL
);
CREATE INDEX pending_age ON pending(collected_at,id);
CREATE TABLE targets (
 mode INTEGER NOT NULL CHECK(mode IN (1,5)), player TEXT NOT NULL,
 rating INTEGER NOT NULL, rank INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
 next_at INTEGER NOT NULL DEFAULT 0, last_at INTEGER, last_count INTEGER,
 PRIMARY KEY(mode,player)
);
CREATE INDEX targets_due ON targets(active,next_at,rank);
CREATE TABLE jobs (
 id TEXT PRIMARY KEY, mode INTEGER NOT NULL, next_at INTEGER NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL DEFAULT 'queued',
 reason TEXT
);
CREATE INDEX jobs_due ON jobs(state,next_at);
CREATE TABLE state (
 id INTEGER PRIMARY KEY CHECK(id=1), lease TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
 pause_until INTEGER NOT NULL DEFAULT 0, day TEXT NOT NULL DEFAULT '',
 requests INTEGER NOT NULL DEFAULT 0, ticks INTEGER NOT NULL DEFAULT 0,
 rank1_at INTEGER NOT NULL DEFAULT 0, rank5_at INTEGER NOT NULL DEFAULT 0,
 rank1_try INTEGER NOT NULL DEFAULT 0, rank5_try INTEGER NOT NULL DEFAULT 0,
 last_error TEXT, last_tick INTEGER
);
INSERT INTO state(id) VALUES(1);
