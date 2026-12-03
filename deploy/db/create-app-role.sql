-- Run ONCE as the owner role (for example in the provider's SQL editor), after
-- replacing the password placeholder with a value from the password manager.
-- Do not save the file with the password in it.
CREATE ROLE cos_app LOGIN PASSWORD '<password from the password manager>'
  NOINHERIT NOCREATEDB NOCREATEROLE NOBYPASSRLS CONNECTION LIMIT 20;
ALTER ROLE cos_app SET statement_timeout = '60s';
ALTER ROLE cos_app SET idle_in_transaction_session_timeout = '30s';
ALTER ROLE cos_app SET search_path = public;
-- Table privileges follow from deploy/db/grants.sql on every deploy.
