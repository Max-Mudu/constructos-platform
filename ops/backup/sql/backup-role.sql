-- Read-only database role for the backups. Run once as an administrator of the database, then set
-- its password with \password constructos_backup (psql asks for it; it is never in a file or in
-- the command history). PostgreSQL 14 or newer.
CREATE ROLE constructos_backup LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 5;
ALTER ROLE constructos_backup SET default_transaction_read_only = on;
GRANT pg_read_all_data TO constructos_backup;
-- If row level security is ever enabled on a table, a dump by this role stops with an error
-- instead of silently leaving rows out. In that case grant BYPASSRLS as well:
--   ALTER ROLE constructos_backup BYPASSRLS;
--
-- Where pg_read_all_data cannot be granted (some managed services), grant reading directly instead,
-- also for tables created later by the role that runs the migrations (<migration role>):
--   GRANT USAGE ON SCHEMA public TO constructos_backup;
--   GRANT SELECT ON ALL TABLES IN SCHEMA public TO constructos_backup;
--   GRANT SELECT ON ALL SEQUENCES IN SCHEMA public TO constructos_backup;
--   ALTER DEFAULT PRIVILEGES FOR ROLE <migration role> IN SCHEMA public GRANT SELECT ON TABLES TO constructos_backup;
--   ALTER DEFAULT PRIVILEGES FOR ROLE <migration role> IN SCHEMA public GRANT SELECT ON SEQUENCES TO constructos_backup;
-- A table the role cannot read stops the backup with an error; it is never left out silently.
