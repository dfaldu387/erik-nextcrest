-- NextCrest index audit. READ-ONLY: it only selects from the system catalogs and changes nothing.
-- Run in the Supabase SQL editor (live database) and paste the results back.
--
-- 1. Expected indexes from migrations that are MISSING on this database.
--    A row here means the migration that creates it was not applied, or the index was dropped.
-- 2. Indexes that are never used (idx_scan = 0). They cost writes and disk IO, so they are candidates to drop.
-- 3. Large tables that are read by sequential scan. These are where a missing index hurts most.

-- 1. Missing expected indexes
WITH expected(name) AS (
  VALUES
    ('idx_properties_state_county'), ('idx_properties_import_batch_id'), ('idx_properties_owner_key'),
    ('idx_properties_owner_name_key'), ('idx_properties_apn_normalized'), ('idx_properties_marketing_status'),
    ('idx_properties_internal_id'), ('idx_properties_next_contact'), ('idx_sc_conv_props_property'),
    ('idx_sc_conversations_account'), ('idx_sc_conversations_property'), ('idx_sc_conversations_phone'),
    ('idx_sc_conversations_last_message_at'), ('idx_sc_messages_contact'), ('idx_marketing_events_phone'),
    ('idx_marketing_events_platform'), ('idx_import_batches_created_at'), ('idx_phone_suppressions_phone'),
    ('idx_property_follow_ups_on'), ('idx_skip_trace_results_property'), ('idx_webhook_events_received')
)
SELECT e.name AS missing_index
FROM expected e
WHERE NOT EXISTS (
  SELECT 1 FROM pg_indexes i WHERE i.schemaname = 'public' AND i.indexname = e.name
);

-- 2. Unused indexes (since statistics were last reset). Skip primary keys and unique constraints.
SELECT s.relname AS table_name, s.indexrelname AS index_name, s.idx_scan,
       pg_size_pretty(pg_relation_size(s.indexrelid)) AS size
FROM pg_stat_user_indexes s
JOIN pg_index x ON x.indexrelid = s.indexrelid
WHERE s.idx_scan = 0 AND NOT x.indisprimary AND NOT x.indisunique
ORDER BY pg_relation_size(s.indexrelid) DESC;

-- 3. Tables read mostly by sequential scan, largest first
SELECT relname AS table_name, seq_scan, idx_scan,
       n_live_tup AS live_rows,
       pg_size_pretty(pg_total_relation_size(relid)) AS total_size
FROM pg_stat_user_tables
WHERE schemaname = 'public' AND seq_scan > 100
ORDER BY seq_scan * GREATEST(n_live_tup, 1) DESC
LIMIT 20;
