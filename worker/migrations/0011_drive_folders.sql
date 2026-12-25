CREATE TABLE IF NOT EXISTS drive_folders (
    drive_id TEXT NOT NULL REFERENCES drives(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    created_at TEXT NOT NULL,
    id TEXT NOT NULL DEFAULT (lower(hex(randomblob(16)))),
    PRIMARY KEY (drive_id, path)
  );
CREATE TABLE IF NOT EXISTS drive_snapshot_folders (
    snapshot_id TEXT NOT NULL REFERENCES drive_snapshots(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    PRIMARY KEY (snapshot_id, path)
  );
