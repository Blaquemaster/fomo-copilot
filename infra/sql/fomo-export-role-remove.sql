-- Removes the temporary export role. Does not remove application rows.
REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM fomo_export;
REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM fomo_export;
REVOKE ALL PRIVILEGES ON SCHEMA public FROM fomo_export;
REVOKE CONNECT ON DATABASE :"dbname" FROM fomo_export;
DROP ROLE fomo_export;
