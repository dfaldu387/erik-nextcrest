-- NextCrest migration 099
-- Data Refresh page: "Could not count records to refresh: canceling statement due to statement timeout".
-- refresh_summary() (088) and refresh_candidates() (088) scan the whole properties table, and the signed-in role
-- (authenticated) has statement_timeout = 8s. Give these two functions the same 120-second limit that
-- refresh_skip_owner_base() got in 098. Only the function setting changes; the function bodies are untouched.
--
-- Rollback: ALTER FUNCTION refresh_summary(integer) RESET statement_timeout;
--           ALTER FUNCTION refresh_candidates(text, text, text, integer, uuid, integer) RESET statement_timeout;

BEGIN;

ALTER FUNCTION refresh_summary(integer) SET statement_timeout = '120s';
ALTER FUNCTION refresh_candidates(text, text, text, integer, uuid, integer) SET statement_timeout = '120s';

COMMIT;
