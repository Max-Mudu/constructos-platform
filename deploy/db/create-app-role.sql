-- The API's database role, cos_app. Run once as the owner role (doadmin on
-- DigitalOcean), connected to the app's database, for example:
--   psql "<owner connection string>" -f deploy/db/create-app-role.sql
-- Safe to run again. No password is ever written in this file.
--
-- The role may already exist (for example added in the provider's panel, which
-- also generates its password). Otherwise it is created here without a
-- password; set one afterwards in psql, which prompts for it:
--   \password cos_app
-- Table privileges follow from deploy/db/grants.sql on every deploy.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'cos_app') THEN
    CREATE ROLE cos_app LOGIN NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 20;
    RAISE NOTICE 'role cos_app created without a password: set one now with \password cos_app';
  ELSE
    RAISE NOTICE 'role cos_app already exists: its password is unchanged';
  END IF;

  -- A role added by another administrator (a provider panel) may not be
  -- changeable by this one. Say so instead of stopping half-way.
  BEGIN
    ALTER ROLE cos_app NOCREATEDB NOCREATEROLE CONNECTION LIMIT 20;
    ALTER ROLE cos_app SET statement_timeout = '60s';
    ALTER ROLE cos_app SET idle_in_transaction_session_timeout = '30s';
    ALTER ROLE cos_app SET search_path = public;
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE WARNING 'cannot change role cos_app as %: statement_timeout 60s, idle_in_transaction_session_timeout 30s and connection limit 20 were not applied. The deploy still checks that the role cannot change the schema.', current_user;
  END;
END $$;

-- Read the result: rolcanlogin must be t; rolsuper, rolcreaterole, rolcreatedb
-- and rolbypassrls must be f.
SELECT rolname, rolcanlogin, rolsuper, rolcreaterole, rolcreatedb, rolbypassrls, rolconnlimit, rolconfig
FROM pg_roles WHERE rolname = 'cos_app';
