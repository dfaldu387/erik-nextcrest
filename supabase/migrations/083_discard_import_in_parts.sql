-- NextCrest migration 083
-- Discarding a large import works, in parts.
--
-- Why: discard_import_batch() archives and deletes every property of an import in one statement. For an import of
-- tens of thousands of properties that runs past the API's statement timeout and returns HTTP 500. It also failed
-- when a deleted property had conversation links: deleting the link fired trg_pts_conv_props, which refreshed the
-- cache row of a property that was already being deleted and broke the foreign key on _pts_cache.
--
-- 1. _trg_pts_conv_props() now refreshes the cache only while the property still exists. Same behaviour otherwise.
-- 2. discard_import_batch_part(batch, limit) archives and deletes up to `limit` properties of the import, with the rows
--    that go with them, exactly as discard_import_batch() does. When no properties are left it archives and removes the
--    batch record. The caller repeats it until batches_removed = 1. discard_import_batch() is unchanged.

BEGIN;

CREATE OR REPLACE FUNCTION _trg_pts_conv_props()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM properties WHERE id = OLD.property_id) THEN
      PERFORM _refresh_pts_property(OLD.property_id);
    END IF;
  ELSE
    PERFORM _refresh_pts_property(NEW.property_id);
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION discard_import_batch_part(p_batch UUID, p_limit INT DEFAULT 2000)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role TEXT;
  v_properties INT := 0;
  v_batches INT := 0;
  v_archived INT := 0;
  v_remaining INT := 0;
  v_n INT;
  r RECORD;
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Sign in to discard an import';
  END IF;
  SELECT role INTO v_role FROM profiles WHERE id = auth.uid();
  IF v_role IS NULL OR v_role NOT IN ('admin', 'owner', 'data_manager') THEN
    RAISE EXCEPTION 'Your account cannot discard imports';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM import_batches WHERE id = p_batch) THEN
    RAISE EXCEPTION 'The import was not found';
  END IF;

  DROP TABLE IF EXISTS discard_part_ids;
  CREATE TEMP TABLE discard_part_ids ON COMMIT DROP AS
    SELECT id FROM properties WHERE import_batch_id = p_batch ORDER BY id LIMIT GREATEST(p_limit, 1);

  IF EXISTS (SELECT 1 FROM discard_part_ids) THEN
    FOR r IN
      SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
      FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
      WHERE c.contype = 'f' AND c.confrelid = 'public.properties'::regclass AND c.confdeltype = 'c' AND array_length(c.conkey, 1) = 1
    LOOP
      EXECUTE format(
        'INSERT INTO discarded_records (discarded_by, batch_id, table_name, row_data)
         SELECT auth.uid(), $1, %L, to_jsonb(t) FROM %s t WHERE t.%I IN (SELECT id FROM discard_part_ids)',
        r.tbl, r.tbl, r.col) USING p_batch;
      GET DIAGNOSTICS v_n = ROW_COUNT;
      v_archived := v_archived + v_n;
    END LOOP;
    INSERT INTO discarded_records (discarded_by, batch_id, table_name, row_data)
    SELECT auth.uid(), p_batch, 'properties', to_jsonb(p) FROM properties p WHERE p.id IN (SELECT id FROM discard_part_ids);
    GET DIAGNOSTICS v_n = ROW_COUNT;
    v_archived := v_archived + v_n;

    DELETE FROM properties WHERE id IN (SELECT id FROM discard_part_ids);
    GET DIAGNOSTICS v_properties = ROW_COUNT;
  END IF;

  SELECT count(*)::int INTO v_remaining FROM properties WHERE import_batch_id = p_batch;
  IF v_remaining = 0 THEN
    INSERT INTO discarded_records (discarded_by, batch_id, table_name, row_data)
    SELECT auth.uid(), p_batch, 'import_batches', to_jsonb(b) FROM import_batches b WHERE b.id = p_batch;
    DELETE FROM import_batches WHERE id = p_batch;
    GET DIAGNOSTICS v_batches = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object('properties_removed', v_properties, 'batches_removed', v_batches, 'rows_archived', v_archived, 'remaining', v_remaining);
END;
$$;

REVOKE ALL ON FUNCTION discard_import_batch_part(UUID, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION discard_import_batch_part(UUID, INT) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
