CREATE TABLE admin_password (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation > 0)
);

CREATE TABLE admin_sessions (
  token_hash TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX admin_sessions_expiry ON admin_sessions(expires_at);
