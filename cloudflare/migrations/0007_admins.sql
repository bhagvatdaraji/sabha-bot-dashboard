CREATE TABLE IF NOT EXISTS admins (
  telegram_id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  added_by TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO admins (telegram_id, name, added_by) VALUES ('8395852074', 'Admin', '5249008933');
