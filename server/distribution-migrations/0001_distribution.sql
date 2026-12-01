-- Separate database: do not alter the raw collection database.
CREATE TABLE dataset (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  id TEXT NOT NULL, sequence INTEGER NOT NULL DEFAULT 0,
  raw_through INTEGER NOT NULL DEFAULT 0, valid_count INTEGER NOT NULL DEFAULT 0,
  active TEXT, organized_at INTEGER, updated_at INTEGER
);
INSERT INTO dataset(singleton,id) VALUES(1, lower(hex(randomblob(16))));
CREATE TABLE uploads (
  id TEXT PRIMARY KEY, hash TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
  received INTEGER NOT NULL DEFAULT 0, records INTEGER NOT NULL DEFAULT 0, parts INTEGER NOT NULL DEFAULT 0,
  chain TEXT NOT NULL, valid_delta INTEGER NOT NULL DEFAULT 0,
  raw_from INTEGER NOT NULL, raw_through INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('active','published','abandoned')),
  sequence INTEGER UNIQUE, created_at INTEGER NOT NULL, published_at INTEGER
);
CREATE UNIQUE INDEX content_once ON uploads(hash) WHERE state IN ('active','published');
CREATE TABLE upload_parts (
  upload_id TEXT NOT NULL REFERENCES uploads(id), offset INTEGER NOT NULL, size INTEGER NOT NULL,
  digest TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY(upload_id,offset)
) WITHOUT ROWID;
-- A pending pointer is visible only after its file is published. Previous pointer
-- remains visible during staging or if the pending file was abandoned.
CREATE TABLE catalog (
  source TEXT NOT NULL, game_id TEXT NOT NULL,
  hash TEXT NOT NULL, file_id TEXT NOT NULL, part_offset INTEGER NOT NULL, ordinal INTEGER NOT NULL, deleted INTEGER NOT NULL,
  prev_hash TEXT, prev_file_id TEXT, prev_offset INTEGER, prev_ordinal INTEGER, prev_deleted INTEGER,
  PRIMARY KEY(source,game_id)
) WITHOUT ROWID;
CREATE VIEW effective_catalog AS
SELECT c.source,c.game_id,
  CASE WHEN u.state='published' THEN c.hash ELSE c.prev_hash END hash,
  CASE WHEN u.state='published' THEN c.file_id ELSE c.prev_file_id END file_id,
  CASE WHEN u.state='published' THEN c.part_offset ELSE c.prev_offset END part_offset,
  CASE WHEN u.state='published' THEN c.ordinal ELSE c.prev_ordinal END ordinal,
  CASE WHEN u.state='published' THEN c.deleted ELSE c.prev_deleted END deleted
FROM catalog c JOIN uploads u ON u.id=c.file_id;
