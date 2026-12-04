-- NextCrest migration 086
-- Conflict-safe property import.
--
-- Problem: the import wrote properties with a plain INSERT of 100 rows. If any one row hit a unique index
-- (properties_state_county_apn_key, properties_parcel_key, properties_landportal_property_id_key or internal_id) - because
-- another user imported the same parcel at the same time, the county was spelled differently ("St. Johns" / "St Johns"),
-- or an insert committed but its response was lost and the browser retried - the whole statement failed and all 100 rows,
-- valid ones included, were reported as failed.
--
-- import_properties_piece inserts the rows with ON CONFLICT DO NOTHING, so the database (not the browser) decides what is
-- a duplicate, even under concurrent imports. It returns one row per input row:
--   outcome 'inserted'     - new property saved by this call
--   outcome 'saved_earlier'- the property already exists and belongs to the same import batch (a retry after a lost response)
--   outcome 'existing'     - the property was already in the database from another source or import (skipped, unchanged)
-- with the id of the property it matched, so phones can be linked to exactly that row.
--
-- SECURITY INVOKER: the caller's row-level security and insert permissions still apply.
-- Rollback: DROP FUNCTION import_properties_piece(JSONB);

BEGIN;

-- Live database: give up quickly if a table is locked by app traffic (retry later), but allow time for index builds/backfill.
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '15min';

CREATE OR REPLACE FUNCTION import_properties_piece(p_rows JSONB)
RETURNS TABLE (row_index INT, internal_id TEXT, property_id UUID, outcome TEXT)
LANGUAGE plpgsql
VOLATILE
AS $$
DECLARE
  v_cols TEXT;
BEGIN
  IF p_rows IS NULL OR jsonb_typeof(p_rows) <> 'array' OR jsonb_array_length(p_rows) = 0 THEN
    RETURN;
  END IF;
  IF jsonb_array_length(p_rows) > 1000 THEN
    RAISE EXCEPTION 'import_properties_piece accepts at most 1000 rows per call' USING ERRCODE = '22023';
  END IF;

  -- Columns: every key used by any row that is a real, writable column of properties. id and timestamps stay database-made.
  SELECT string_agg(quote_ident(c.column_name), ', ' ORDER BY c.ordinal_position)
  INTO v_cols
  FROM information_schema.columns c
  WHERE c.table_schema = 'public'
    AND c.table_name = 'properties'
    AND c.column_name NOT IN ('id', 'created_at', 'updated_at', 'apn_normalized')
    AND c.is_generated = 'NEVER'
    AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_rows) e WHERE e ? c.column_name
    );

  IF v_cols IS NULL OR position('internal_id' IN v_cols) = 0 THEN
    RAISE EXCEPTION 'Each row needs an internal_id' USING ERRCODE = '22023';
  END IF;

  -- One statement: the insert runs in a data-modifying CTE; rows it skipped are looked up in the snapshot taken before
  -- it, i.e. among the properties that already existed.
  RETURN QUERY EXECUTE format(
    $q$
    WITH ins AS (
      INSERT INTO properties (%1$s)
      SELECT %1$s FROM jsonb_populate_recordset(NULL::properties, $1)
      ON CONFLICT DO NOTHING
      RETURNING id, internal_id
    ),
    src AS (
      SELECT (e.ord - 1)::int AS idx,
             e.j ->> 'internal_id' AS iid,
             upper(btrim(e.j ->> 'state')) AS st,
             lower(btrim(e.j ->> 'county')) AS co,
             parcel_apn_key(e.j ->> 'apn_raw') AS apn,
             nullif(e.j ->> 'landportal_property_id', '') AS lpid,
             nullif(e.j ->> 'import_batch_id', '')::uuid AS batch,
             min((e.ord - 1)::int) OVER (PARTITION BY e.j ->> 'internal_id') AS first_idx
      FROM jsonb_array_elements($1) WITH ORDINALITY AS e(j, ord)
    )
    SELECT s.idx,
           s.iid,
           COALESCE(ins.id, m.id),
           CASE
             -- A row repeated inside one call is inserted once; the first copy counts as inserted, the others as existing.
             WHEN ins.id IS NOT NULL AND s.idx = s.first_idx THEN 'inserted'
             WHEN ins.id IS NULL AND m.id IS NOT NULL AND s.batch IS NOT NULL AND m.import_batch_id = s.batch THEN 'saved_earlier'
             ELSE 'existing'
           END
    FROM src s
    LEFT JOIN ins ON ins.internal_id = s.iid
    LEFT JOIN LATERAL (
      SELECT p.id, p.import_batch_id
      FROM properties p
      WHERE ins.id IS NULL
        AND (
          p.internal_id = s.iid
          OR (s.apn IS NOT NULL AND upper(p.state) = s.st AND lower(p.county) = s.co AND p.apn_normalized = s.apn)
          OR (s.lpid IS NOT NULL AND p.landportal_property_id = s.lpid)
        )
      ORDER BY (p.internal_id = s.iid) DESC
      LIMIT 1
    ) m ON TRUE
    ORDER BY s.idx
    $q$,
    v_cols
  ) USING p_rows;
END;
$$;

-- Signed-in users only (as every app function since migration 076).
REVOKE ALL ON FUNCTION import_properties_piece(JSONB) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION import_properties_piece(JSONB) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
