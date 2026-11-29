-- Removes only fomo_export. Safe when the role was never created or was already dropped.
-- Does not delete, truncate, or drop application data.

SET client_min_messages TO warning;

SELECT pg_terminate_backend(pid)
FROM pg_stat_activity
WHERE usename = 'fomo_export'
  AND pid <> pg_backend_pid();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fomo_export') THEN
    EXECUTE 'REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM fomo_export';
    EXECUTE 'REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM fomo_export';
    EXECUTE 'REVOKE ALL PRIVILEGES ON SCHEMA public FROM fomo_export';
  END IF;
END $$;

SELECT format('REVOKE CONNECT ON DATABASE %I FROM fomo_export', :'dbname')
WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fomo_export')
\gexec

DROP ROLE IF EXISTS fomo_export;
