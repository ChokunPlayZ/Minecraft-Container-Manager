-- Contents live under MCM_DATA_DIR/file-history/<server_id>/<revision>.
CREATE TABLE file_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id TEXT NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    revision TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    saved_at TEXT NOT NULL
);
CREATE INDEX file_versions_path ON file_versions(server_id, path, id);
CREATE INDEX file_versions_revision ON file_versions(server_id, revision);
