-- NextCrest migration 089
-- Campaign performance per SmarterContact campaign and account.
--
-- Before this, the Campaigns page grouped properties by county and called that a campaign; "texts sent" was the number of
-- campaigns per property and every incoming message (STOP included) counted as a reply.
--
-- campaign_performance() reads what NextCrest actually has:
--   - campaigns + marketing_events (event_type sms_sent / message_sent): the campaign history uploaded from SmarterContact,
--     with the account (marketing_events.account_id), send dates and the file it came from (campaigns.metadata->>'filename').
--   - smartercontact_conversations / smartercontact_messages: the synced inbox of each account, for replies and opt-outs.
--   - phone_suppressions: wrong numbers and opt-outs recorded from labels, webhooks and manual marking.
-- One row per campaign and account, so a campaign name used in both Primary and Z is never merged.
--
-- Definitions (the page shows them):
--   texts_sent      = sms send events of the campaign (one per contact texted, as SmarterContact's history file lists them)
--   leads_targeted  = distinct phone numbers (or properties, when the file had no phone) texted by the campaign
--   replies         = texted numbers whose conversation in the same account has an incoming message on or after the
--                     campaign's first send, not counting numbers that opted out (a STOP is an opt-out, not a reply)
--   reply_rate      = replies / texts_sent * 100 (computed on the page)
--   wrong_numbers   = texted numbers marked as wrong numbers
--   opt_outs        = texted numbers that opted out (suppression or the account's Opted out folder)
-- Follow-ups are not returned: SmarterContact does not provide them per campaign; the page says so instead of showing 0.
--
-- SECURITY INVOKER: row-level security limits each user to the accounts and properties they may see.
-- Rollback: DROP FUNCTION campaign_performance(TEXT, TIMESTAMPTZ);

BEGIN;

-- Live database: give up quickly if a table is locked by app traffic (retry later), but allow time for index builds/backfill.
SET LOCAL lock_timeout = '10s';
SET LOCAL statement_timeout = '15min';

CREATE INDEX IF NOT EXISTS idx_marketing_events_campaign_account ON marketing_events (campaign_id, account_id) WHERE campaign_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sc_messages_incoming ON smartercontact_messages (contact_id, created_at) WHERE direction = 'incoming';

CREATE OR REPLACE FUNCTION campaign_performance(p_account_id TEXT DEFAULT NULL, p_since TIMESTAMPTZ DEFAULT NULL)
RETURNS TABLE (
  campaign_id UUID,
  campaign_name TEXT,
  file_name TEXT,
  platform TEXT,
  account_id TEXT,
  states TEXT[],
  counties TEXT[],
  started_at TIMESTAMPTZ,
  last_sent_at TIMESTAMPTZ,
  last_reply_at TIMESTAMPTZ,
  last_synced_at TIMESTAMPTZ,
  leads_targeted INT,
  texts_sent INT,
  replies INT,
  wrong_numbers INT,
  opt_outs INT
)
LANGUAGE sql
STABLE
AS $$
  WITH ev AS (
    SELECT e.campaign_id, coalesce(nullif(e.account_id, ''), '') AS acct, e.property_id, e.phone_number,
           coalesce(e.event_date, e.created_at) AS sent_at, e.created_at
    FROM marketing_events e
    WHERE e.campaign_id IS NOT NULL
      AND e.event_type IN ('sms_sent', 'message_sent')
      AND (p_account_id IS NULL OR e.account_id = p_account_id)
      AND (p_since IS NULL OR coalesce(e.event_date, e.created_at) >= p_since)
  ),
  grp AS (
    SELECT ev.campaign_id, ev.acct,
           count(*)::int AS sent,
           count(DISTINCT coalesce(ev.phone_number, ev.property_id::text))::int AS leads,
           min(ev.sent_at) AS started,
           max(ev.sent_at) AS last_sent,
           max(ev.created_at) AS synced,
           array_agg(DISTINCT ev.phone_number) FILTER (WHERE ev.phone_number IS NOT NULL) AS phones,
           array_agg(DISTINCT ev.property_id) AS props
    FROM ev
    GROUP BY ev.campaign_id, ev.acct
  )
  SELECT
    g.campaign_id,
    c.name,
    nullif(c.metadata ->> 'filename', ''),
    c.source,
    nullif(g.acct, ''),
    place.states,
    place.counties,
    g.started,
    g.last_sent,
    resp.last_reply,
    greatest(g.synced, c.updated_at),
    g.leads,
    g.sent,
    coalesce(resp.replied, 0),
    coalesce(sup.wrong, 0),
    coalesce(sup.opted, 0) + coalesce(resp.opted_folder_only, 0)
  FROM grp g
  JOIN campaigns c ON c.id = g.campaign_id
  LEFT JOIN LATERAL (
    SELECT array_agg(DISTINCT p.state ORDER BY p.state) FILTER (WHERE p.state IS NOT NULL) AS states,
           array_agg(DISTINCT p.county ORDER BY p.county) FILTER (WHERE p.county IS NOT NULL) AS counties
    FROM properties p
    WHERE p.id = ANY (g.props)
  ) place ON TRUE
  LEFT JOIN LATERAL (
    SELECT count(DISTINCT pn.phone_number) FILTER (WHERE s.suppression_type = 'wrong_number')::int AS wrong,
           count(DISTINCT pn.phone_number) FILTER (WHERE s.suppression_type = 'opt_out')::int AS opted,
           array_agg(DISTINCT pn.phone_number) FILTER (WHERE s.suppression_type = 'opt_out') AS opted_phones
    FROM phone_numbers pn
    JOIN phone_suppressions s ON s.phone_number_id = pn.id
    WHERE pn.phone_number = ANY (coalesce(g.phones, '{}'))
  ) sup ON TRUE
  LEFT JOIN LATERAL (
    SELECT
      count(DISTINCT cv.phone) FILTER (
        WHERE inc.first_reply IS NOT NULL
          AND NOT ('opted_out' = ANY (cv.folders))
          AND NOT (cv.phone = ANY (coalesce(sup.opted_phones, '{}')))
      )::int AS replied,
      max(inc.first_reply) AS last_reply,
      count(DISTINCT cv.phone) FILTER (
        WHERE 'opted_out' = ANY (cv.folders) AND NOT (cv.phone = ANY (coalesce(sup.opted_phones, '{}')))
      )::int AS opted_folder_only
    FROM smartercontact_conversations cv
    LEFT JOIN LATERAL (
      SELECT coalesce(
        (SELECT max(m.created_at) FROM smartercontact_messages m
          WHERE m.contact_id = cv.contact_id AND m.direction = 'incoming' AND m.created_at >= g.started),
        CASE WHEN cv.last_direction = 'incoming' AND cv.last_message_at >= g.started THEN cv.last_message_at END
      ) AS first_reply
    ) inc ON TRUE
    WHERE cv.phone = ANY (coalesce(g.phones, '{}'))
      AND (g.acct = '' OR cv.account_id = g.acct)
  ) resp ON TRUE
  ORDER BY g.started DESC NULLS LAST, c.name
$$;

REVOKE ALL ON FUNCTION campaign_performance(TEXT, TIMESTAMPTZ) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION campaign_performance(TEXT, TIMESTAMPTZ) TO authenticated;

COMMIT;

NOTIFY pgrst, 'reload schema';
