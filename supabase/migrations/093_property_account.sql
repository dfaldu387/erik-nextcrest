-- NextCrest migration 093
-- Store the SmarterContact account on each property.
-- Why: an account was only inferred from a property's conversations, so ~90% of properties (never texted) had no account
-- and disappeared under any account filter. All current Land Portal data was imported from the Primary account.
--
-- What: properties.account_id, default 'primary'. A constant default is a metadata-only change in Postgres, so the
-- existing rows are set to 'primary' without rewriting the table. New rows get 'primary' too, until imports carry their
-- own account.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE properties ADD COLUMN IF NOT EXISTS account_id TEXT NOT NULL DEFAULT 'primary';

COMMIT;

NOTIFY pgrst, 'reload schema';
