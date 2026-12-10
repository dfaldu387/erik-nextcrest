-- NextCrest migration 109
-- Merge confirmed duplicate owners (Erik, Dec 2026). Owners whose records differ only by a unit designator are one owner.
--
-- A group is merged only when ALL of these hold:
--   * the same owner name, mailing state and mailing ZIP;
--   * the mailing street address starts with a house number, and is the same once a unit designator
--     (UNIT, APT, STE, SUITE, SPC, BLDG or #, and everything after it) is removed;
--   * the addresses really differ, so at least one of them has a unit designator.
-- Rural "LOT" addresses are not treated as units, so they are never merged.
--
-- Nothing is deleted:
--   * properties: owner_key is changed to the canonical key. Every property stays, with its phones and history.
--   * skip_trace_results / skip_trace_phones / skip_trace_order_owners: rows move to the canonical key so the owner
--     is not shown as untraced. A row is left on the old key only when the canonical key already has the same job,
--     which keeps the unique keys valid and loses nothing.
--   * owners: old rows are kept (owner_verification_history references them).
--   * Every moved row is written to owner_key_merge_log, so the merge can be reversed.
--
-- The canonical key is the one with the bare street address when there is one, otherwise the key with most properties.
--
-- Rollback (uses owner_key_merge_log; run inside one transaction):
--   UPDATE properties p SET owner_key = l.old_owner_key FROM owner_key_merge_log l
--     WHERE l.table_name = 'properties' AND p.id::text = l.row_id;
--   UPDATE skip_trace_results r SET owner_key = l.old_owner_key FROM owner_key_merge_log l
--     WHERE l.table_name = 'skip_trace_results' AND r.id::text = l.row_id;
--   (same for skip_trace_phones and skip_trace_order_owners, using their rows in the log)

BEGIN;

CREATE TABLE IF NOT EXISTS owner_key_merge_log (
  id BIGSERIAL PRIMARY KEY,
  merged_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(),
  table_name TEXT NOT NULL,
  row_id TEXT NOT NULL,
  old_owner_key TEXT NOT NULL,
  new_owner_key TEXT NOT NULL
);
ALTER TABLE owner_key_merge_log ENABLE ROW LEVEL SECURITY;

CREATE TEMP TABLE owner_merge_plan ON COMMIT DROP AS
WITH k AS (
  SELECT owner_key,
         split_part(owner_key, '|', 1) AS n,
         split_part(owner_key, '|', 2) AS a,
         split_part(owner_key, '|', 3) AS s,
         split_part(owner_key, '|', 4) AS z,
         count(*) AS props
  FROM properties WHERE owner_key IS NOT NULL
  GROUP BY 1, 2, 3, 4, 5
), b AS (
  SELECT *, btrim(regexp_replace(a, ' (UNIT|APT|STE|SUITE|SPC|BLDG|#).*$', '')) AS base FROM k
), g AS (
  SELECT n, s, z, base FROM b
  WHERE base ~ '^[0-9]'
  GROUP BY n, s, z, base
  HAVING count(*) > 1 AND count(DISTINCT a) > 1
), m AS (
  SELECT b.*, row_number() OVER (
    PARTITION BY b.n, b.s, b.z, b.base
    ORDER BY (b.a = b.base) DESC, b.props DESC, b.owner_key
  ) AS rn
  FROM b JOIN g USING (n, s, z, base)
), canon AS (
  SELECT n, s, z, base, owner_key AS canonical FROM m WHERE rn = 1
)
SELECT m.owner_key AS old_key, c.canonical AS new_key, m.props
FROM m JOIN canon c USING (n, s, z, base)
WHERE m.rn > 1;

-- 1. Properties: keep every property, change only its owner key.
INSERT INTO owner_key_merge_log (table_name, row_id, old_owner_key, new_owner_key)
SELECT 'properties', p.id::text, p.owner_key, pl.new_key
FROM properties p JOIN owner_merge_plan pl ON p.owner_key = pl.old_key;

UPDATE properties p SET owner_key = pl.new_key
FROM owner_merge_plan pl
WHERE p.owner_key = pl.old_key;

-- 2. Skip-trace results: one row per (new key, job) moves; a row that would collide stays on the old key.
CREATE TEMP TABLE sr_move ON COMMIT DROP AS
SELECT DISTINCT ON (pl.new_key, r.skip_trace_job_id) r.id, r.owner_key AS old_key, pl.new_key
FROM skip_trace_results r JOIN owner_merge_plan pl ON r.owner_key = pl.old_key
WHERE NOT EXISTS (SELECT 1 FROM skip_trace_results x WHERE x.owner_key = pl.new_key AND x.skip_trace_job_id = r.skip_trace_job_id)
ORDER BY pl.new_key, r.skip_trace_job_id, r.id;

INSERT INTO owner_key_merge_log (table_name, row_id, old_owner_key, new_owner_key)
SELECT 'skip_trace_results', mv.id::text, mv.old_key, mv.new_key FROM sr_move mv;

UPDATE skip_trace_results r SET owner_key = mv.new_key FROM sr_move mv WHERE r.id = mv.id;

-- 3. Skip-trace phones: same rule, keyed by job and phone number.
CREATE TEMP TABLE sp_move ON COMMIT DROP AS
SELECT DISTINCT ON (pl.new_key, r.skip_trace_job_id, r.phone_number) r.id, r.owner_key AS old_key, pl.new_key
FROM skip_trace_phones r JOIN owner_merge_plan pl ON r.owner_key = pl.old_key
WHERE NOT EXISTS (
  SELECT 1 FROM skip_trace_phones x
  WHERE x.owner_key = pl.new_key AND x.skip_trace_job_id = r.skip_trace_job_id AND x.phone_number = r.phone_number
)
ORDER BY pl.new_key, r.skip_trace_job_id, r.phone_number, r.id;

INSERT INTO owner_key_merge_log (table_name, row_id, old_owner_key, new_owner_key)
SELECT 'skip_trace_phones', mv.id::text, mv.old_key, mv.new_key FROM sp_move mv;

UPDATE skip_trace_phones r SET owner_key = mv.new_key FROM sp_move mv WHERE r.id = mv.id;

-- 4. Skip-trace order owners: primary key (order_id, owner_key).
CREATE TEMP TABLE so_move ON COMMIT DROP AS
SELECT DISTINCT ON (pl.new_key, r.order_id) r.order_id, r.owner_key AS old_key, pl.new_key
FROM skip_trace_order_owners r JOIN owner_merge_plan pl ON r.owner_key = pl.old_key
WHERE NOT EXISTS (SELECT 1 FROM skip_trace_order_owners x WHERE x.owner_key = pl.new_key AND x.order_id = r.order_id)
ORDER BY pl.new_key, r.order_id, r.owner_key;

INSERT INTO owner_key_merge_log (table_name, row_id, old_owner_key, new_owner_key)
SELECT 'skip_trace_order_owners', mv.order_id::text, mv.old_key, mv.new_key FROM so_move mv;

UPDATE skip_trace_order_owners r SET owner_key = mv.new_key
FROM so_move mv WHERE r.order_id = mv.order_id AND r.owner_key = mv.old_key;

-- 5. Stop if any property is still on an old key, so the whole merge rolls back.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM properties p
    WHERE p.owner_key IN (SELECT old_key FROM owner_merge_plan)
  ) THEN
    RAISE EXCEPTION 'Owner merge stopped: properties still use an old owner key';
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
