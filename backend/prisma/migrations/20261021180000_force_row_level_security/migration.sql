-- Row-level security becomes binding for the table owner as well.
--
-- The application now connects as nexus_app, which owns no table, and sets
-- app.current_org as the first statement of every transaction. Work with no
-- tenant (sign-in, the billing webhook, the document worker, platform
-- administration, migrations and the seed) connects through
-- DATABASE_SYSTEM_URL, a role with BYPASSRLS or a superuser.
--
-- FORCE closes the last way around the policies: an owner connection that is
-- not allowed to bypass row-level security now sees only the organization in
-- app.current_org, and nothing when it is unset.
--
-- The list of tables is read from pg_policies, so a table policied by a later
-- migration is covered by writing that migration's own FORCE. A table with
-- row-level security enabled and no policy stops this migration instead of
-- being skipped, because for a non-owning role it would hold no visible rows.

DO $$
DECLARE
  t record;
BEGIN
  FOR t IN
    SELECT c.relname
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = current_schema()
      AND c.relkind = 'r'
      AND c.relrowsecurity
      AND NOT EXISTS (
        SELECT 1 FROM pg_policies p WHERE p.schemaname = n.nspname AND p.tablename = c.relname
      )
  LOOP
    RAISE EXCEPTION 'Table % has row-level security enabled and no policy', t.relname;
  END LOOP;

  FOR t IN
    SELECT DISTINCT tablename FROM pg_policies WHERE schemaname = current_schema()
  LOOP
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t.tablename);
  END LOOP;
END $$;
