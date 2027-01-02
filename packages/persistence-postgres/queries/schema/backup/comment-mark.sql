-- COMMENT takes no bind parameters: the mark set by set-mark.sql is quoted by format().
DO $$
BEGIN
  EXECUTE format('COMMENT ON SCHEMA codexia_backup IS %L', current_setting('codexia.backup_mark'));
END $$
