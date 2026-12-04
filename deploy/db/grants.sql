-- Privileges of the API's database role, applied by deploy/deploy.sh after the
-- migration step on every deploy, with MIGRATION_DATABASE_URL (the role that
-- owns the tables). Safe to run again.
--
-- The API connects as "cos_app": it may read and write rows, never change the
-- schema. The role itself is created once by the owner (docs/VPS-DEPLOYMENT.md,
-- "Database roles"), because it has a password.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cos_app') THEN
    RAISE EXCEPTION 'role cos_app does not exist: create it first (docs/VPS-DEPLOYMENT.md, "Database roles")';
  END IF;
  IF current_user = 'cos_app' THEN
    RAISE EXCEPTION 'MIGRATION_DATABASE_URL must use the owner role, not cos_app';
  END IF;
END $$;

-- Nobody but the owner creates objects in the schema. Only the schema's owner
-- can revoke this (on PostgreSQL 15 and later, public belongs to the database
-- owner); for anyone else REVOKE only warns, so the result is checked.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
DO $$
BEGIN
  IF has_schema_privilege('public', 'public', 'CREATE') THEN
    RAISE EXCEPTION 'every role can still create objects in schema public: % does not own it (owner: %). As that owner, run: REVOKE CREATE ON SCHEMA public FROM PUBLIC',
      current_user, (SELECT nspowner::regrole FROM pg_namespace WHERE nspname = 'public');
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO cos_app;
REVOKE CREATE ON SCHEMA public FROM cos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO cos_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO cos_app;
-- Tables and sequences that later migrations create (by the role running this).
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cos_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO cos_app;

-- Migration history: readable (the deploy checks it with the API's connection),
-- never writable.
REVOKE ALL ON TABLE public."_prisma_migrations" FROM cos_app;
GRANT SELECT ON TABLE public."_prisma_migrations" TO cos_app;

-- Audit history is append-only: the API never changes or removes a row.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE public.audit_logs FROM cos_app;

-- Hosted PostgreSQL services may add roles of their own data API. The app does
-- not use them: they get no access to its tables. Skipped where they do not exist.
DO $$
DECLARE r text;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN
      EXECUTE format('REVOKE ALL ON ALL TABLES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM %I', r);
      EXECUTE format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM %I', r);
      EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM %I', r);
    END IF;
  END LOOP;
END $$;
