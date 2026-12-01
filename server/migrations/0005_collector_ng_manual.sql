CREATE TABLE collector_ng_new (
  source TEXT NOT NULL REFERENCES collector_settings(source),
  player_key TEXT NOT NULL,
  player TEXT NOT NULL,
  mode INTEGER CHECK (mode IN (1,5)),
  stage TEXT NOT NULL CHECK (stage IN ('history','game','manual')),
  game_id TEXT,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (source, player_key),
  CHECK ((stage = 'manual' AND mode IS NULL AND game_id IS NULL)
     OR (stage IN ('history','game') AND mode IS NOT NULL))
) WITHOUT ROWID;
INSERT INTO collector_ng_new (source,player_key,player,mode,stage,game_id,reason,created_at)
SELECT source,player_key,player,mode,stage,game_id,reason,created_at FROM collector_ng;
DROP TABLE collector_ng;
ALTER TABLE collector_ng_new RENAME TO collector_ng;
CREATE INDEX collector_ng_recent ON collector_ng(source,created_at DESC,player_key);
