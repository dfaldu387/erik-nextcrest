-- Fills the columns added in 076 so the importers do not each have to know about them.
--  * skip_trace_results.cost_tokens: Land Portal charges one token per submitted row and refunds rows with no match.
--  * skip_trace_results.retry_reason: set when the owner already had a result from another job.
--  * marketing_events.channel / tags / account_id / external_id: taken from the importer's raw_source_data. The external ID
--    is a fixed hash of the same fields the importer uses to skip repeats, so a repeat can never be added twice.

BEGIN;

CREATE OR REPLACE FUNCTION fill_skip_trace_result_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.cost_tokens IS NULL THEN
    NEW.cost_tokens := CASE WHEN NEW.outcome = 'matched' THEN 1 ELSE 0 END;
  END IF;
  IF NEW.retry_reason IS NULL AND EXISTS (
    SELECT 1 FROM skip_trace_results r WHERE r.owner_key = NEW.owner_key AND r.skip_trace_job_id <> NEW.skip_trace_job_id
  ) THEN
    NEW.retry_reason := 'repeat_trace';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_skip_trace_results_fill ON skip_trace_results;
CREATE TRIGGER trg_skip_trace_results_fill BEFORE INSERT ON skip_trace_results
  FOR EACH ROW EXECUTE FUNCTION fill_skip_trace_result_columns();

-- Existing rows. The oldest trace of an owner is the first, every later job is a repeat.
UPDATE skip_trace_results SET cost_tokens = CASE WHEN outcome = 'matched' THEN 1 ELSE 0 END WHERE cost_tokens IS NULL;
UPDATE skip_trace_results r SET retry_reason = 'repeat_trace'
WHERE r.retry_reason IS NULL
  AND EXISTS (
    SELECT 1 FROM skip_trace_results o
    WHERE o.owner_key = r.owner_key AND o.skip_trace_job_id <> r.skip_trace_job_id
      AND (o.traced_at, o.skip_trace_job_id) < (r.traced_at, r.skip_trace_job_id));

CREATE OR REPLACE FUNCTION fill_marketing_event_columns()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  raw JSONB := coalesce(NEW.raw_source_data, '{}'::jsonb);
BEGIN
  IF NEW.channel IS NULL THEN NEW.channel := nullif(raw ->> 'channel', ''); END IF;
  IF NEW.account_id IS NULL THEN NEW.account_id := nullif(raw ->> 'account', ''); END IF;
  IF NEW.tags IS NULL AND jsonb_typeof(raw -> 'tags') = 'array' THEN
    NEW.tags := ARRAY(SELECT jsonb_array_elements_text(raw -> 'tags'));
  END IF;
  -- Only events from a file import (they carry the file name) get a derived ID. Webhook and sync events keep their own.
  IF NEW.external_id IS NULL AND raw ? 'filename' THEN
    NEW.external_id := md5(concat_ws('|', NEW.property_id, NEW.campaign_id, NEW.event_type, NEW.event_date, coalesce(NEW.phone_number, '')));
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_marketing_events_fill ON marketing_events;
CREATE TRIGGER trg_marketing_events_fill BEFORE INSERT ON marketing_events
  FOR EACH ROW EXECUTE FUNCTION fill_marketing_event_columns();

UPDATE marketing_events SET
  channel = coalesce(channel, nullif(raw_source_data ->> 'channel', '')),
  account_id = coalesce(account_id, nullif(raw_source_data ->> 'account', '')),
  tags = coalesce(tags, CASE WHEN jsonb_typeof(raw_source_data -> 'tags') = 'array' THEN ARRAY(SELECT jsonb_array_elements_text(raw_source_data -> 'tags')) END),
  external_id = coalesce(external_id, CASE WHEN raw_source_data ? 'filename'
    THEN md5(concat_ws('|', property_id, campaign_id, event_type, event_date, coalesce(phone_number, ''))) END)
WHERE raw_source_data IS NOT NULL
  AND (channel IS NULL OR tags IS NULL OR (external_id IS NULL AND raw_source_data ? 'filename'));

REVOKE ALL ON FUNCTION fill_skip_trace_result_columns() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION fill_marketing_event_columns() FROM PUBLIC, anon;

COMMIT;

NOTIFY pgrst, 'reload schema';
