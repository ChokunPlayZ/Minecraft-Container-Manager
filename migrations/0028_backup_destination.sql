-- Directory that received a local archive when an administrator chose a backup
-- destination. Empty means MCM_BACKUP_DIR or the default MCM_DATA_DIR/backups.
ALTER TABLE backups ADD COLUMN storage_dir TEXT NOT NULL DEFAULT '';
