-- NextCrest migration 114
-- Search & Buy showed "Could not load parcels: canceling statement due to statement timeout", and owned_parcels_after
-- returned HTTP 500. The signed-in role has an 8 second statement limit, and these functions had no override.
-- What: a 120 second limit on the two owned-parcel functions (the same fix as migrations 099, 106 and 113).
-- No data or index changes. Rollback: ALTER FUNCTION ... RESET statement_timeout.

ALTER FUNCTION owned_parcels_after(TEXT, TEXT, UUID, INT) SET statement_timeout = '120s';
ALTER FUNCTION owned_parcels_for_county(TEXT, TEXT, INT, INT) SET statement_timeout = '120s';

NOTIFY pgrst, 'reload schema';
