-- NextCrest migration 106
-- Automatic skip-trace loading failed on five large jobs with "canceling statement due to statement timeout".
-- Why: skip_trace_ingest() runs skip_trace_match() for the whole job in one call. PostgREST connects as the
-- authenticator role, which has statement_timeout = 8s, so any job that takes longer is cancelled and the sync gives up
-- after 5 attempts (skip_trace_sync_log: deefb9c0, 6614d464, e7de081e, 8c37f043, be9ddf55 and others).
-- What: a function-level timeout of 120s on skip_trace_ingest, the same fix migration 099 applied to the refresh functions.
-- The function-level setting overrides the role's 8s for this call only. No data changes.
--
-- Rollback: ALTER FUNCTION skip_trace_ingest(TEXT, JSONB, TIMESTAMP WITH TIME ZONE) RESET statement_timeout;

ALTER FUNCTION skip_trace_ingest(TEXT, JSONB, TIMESTAMP WITH TIME ZONE) SET statement_timeout = '120s';

NOTIFY pgrst, 'reload schema';
