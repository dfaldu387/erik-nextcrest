-- Check Before Buying: owned parcels read by keyset, not OFFSET.
-- Why: owned_parcels_for_county() skipped rows with OFFSET. Under row-level security the database checks each skipped
-- row, so deeper pages took longer (about 4 s at row 5,000). Counties loaded at the same time then hit the signed-in
-- role's 8 s limit (error 57014).
-- What: owned_parcels_after() returns the next page after a given id. Each page only checks its own rows, so every
-- page takes about the same time as the first one. The old function stays in place, unused.

BEGIN;

CREATE OR REPLACE FUNCTION owned_parcels_after(p_state TEXT, p_county TEXT, p_after UUID DEFAULT NULL, p_limit INT DEFAULT 1000)
RETURNS SETOF properties
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  SELECT p.*
  FROM properties p
  WHERE lower(p.state) = lower(btrim(p_state))
    AND lower(p.county) = lower(btrim(p_county))
    AND (p_after IS NULL OR p.id > p_after)
  ORDER BY p.id
  LIMIT least(greatest(p_limit, 1), 1000);
$$;

REVOKE ALL ON FUNCTION owned_parcels_after(TEXT, TEXT, UUID, INT) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION owned_parcels_after(TEXT, TEXT, UUID, INT) TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
