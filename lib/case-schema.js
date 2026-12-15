// Store capture facts once. Machine rematches may change finish_events, never the original observation.
export function caseSchema(sql) {
  sql`CREATE TABLE IF NOT EXISTS studio_audit_releases (
    release TEXT PRIMARY KEY, started_at TIMESTAMPTZ NOT NULL, ends_at TIMESTAMPTZ NOT NULL
  )`;
  sql`CREATE TABLE IF NOT EXISTS finish_cases (
    event_id TEXT PRIMARY KEY, case_id TEXT UNIQUE NOT NULL, original JSONB NOT NULL,
    legacy BOOLEAN NOT NULL DEFAULT FALSE, observed_at TIMESTAMPTZ NOT NULL,
    confirmed_at TIMESTAMPTZ, changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`;
  sql`CREATE TABLE IF NOT EXISTS finish_case_actions (
    resolution_id TEXT PRIMARY KEY, operation_id TEXT NOT NULL UNIQUE, event_id TEXT NOT NULL,
    case_id TEXT NOT NULL, revision BIGINT NOT NULL, actor_name TEXT NOT NULL, action TEXT NOT NULL,
    previous JSONB NOT NULL, correction JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    undone_at TIMESTAMPTZ, undone_by TEXT
  )`;
  sql`CREATE UNIQUE INDEX IF NOT EXISTS case_action_current ON finish_case_actions(event_id) WHERE undone_at IS NULL`;
  sql`CREATE OR REPLACE VIEW inbox_events AS
    SELECT e.* FROM effective_finish_events e WHERE NOT EXISTS(
      SELECT 1 FROM finish_case_actions a WHERE a.event_id=e.event_id AND a.undone_at IS NULL)
    UNION ALL
    SELECT projected.* FROM effective_finish_events e
    JOIN finish_case_actions a ON a.event_id=e.event_id AND a.undone_at IS NULL
    CROSS JOIN LATERAL jsonb_populate_record(e, CASE WHEN a.action='correct' THEN jsonb_build_object(
      'video_id',a.correction->>'videoId','channel',a.correction->>'channel','channel_id',a.correction->>'channelId',
      'test_id',a.correction->>'testId','test_run_id',COALESCE(a.correction->>'testRunId',''),
      'processing_status',CASE WHEN a.correction ? 'testRunId' THEN 'matched' ELSE 'unmatched' END,
      'payload',e.payload || jsonb_build_object('explicitTestType',a.correction->>'testType','evidenceVideoId',a.correction->>'videoId'),
      'matched_confidence','manual_correction') ELSE
      '{"processing_status":"unmatched","test_id":null,"test_run_id":""}'::jsonb END) projected
    WHERE a.action IN ('correct','new_test')`;
  sql`CREATE TABLE IF NOT EXISTS finish_verifications (
    job_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, case_id TEXT NOT NULL, revision BIGINT NOT NULL,
    connector_id TEXT NOT NULL, lease_token TEXT NOT NULL, channel_id TEXT NOT NULL, video_id TEXT NOT NULL,
    started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), expires_at TIMESTAMPTZ NOT NULL,
    completed_at TIMESTAMPTZ, status TEXT NOT NULL DEFAULT 'pending', evidence JSONB
  )`;
  sql`CREATE INDEX IF NOT EXISTS case_verification_attempts ON finish_verifications(event_id,revision,started_at DESC)`;
  sql`CREATE INDEX IF NOT EXISTS case_verification_rate ON finish_verifications(channel_id,started_at DESC)`;
  sql`CREATE OR REPLACE FUNCTION detector_capture_case() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.source <> 'metadata' THEN
        INSERT INTO finish_cases(event_id,case_id,original,observed_at,confirmed_at)
        VALUES (NEW.event_id,'event:' || NEW.event_id,to_jsonb(NEW),NEW.observed_at,
          CASE WHEN NEW.processing_status='matched' THEN NEW.created_at END)
        ON CONFLICT(event_id) DO UPDATE SET changed_at=clock_timestamp(),
          confirmed_at=COALESCE(finish_cases.confirmed_at,EXCLUDED.confirmed_at);
        IF NEW.processing_status IN ('matched','unmatched') THEN
          INSERT INTO alert_cases(case_id,revision,observed_at)
          SELECT 'event:' || NEW.event_id,0,NEW.observed_at FROM alert_settings WHERE NEW.observed_at >= activated_at
          ON CONFLICT DO NOTHING;
        END IF;
      END IF;
      RETURN NEW;
    END $$`;
  sql`DROP TRIGGER IF EXISTS detector_case_change ON finish_events`;
  sql`CREATE TRIGGER detector_case_change AFTER INSERT OR UPDATE OF processing_status,test_run_id,matched_confidence
    ON finish_events FOR EACH ROW EXECUTE FUNCTION detector_capture_case()`;
  sql`INSERT INTO finish_cases(event_id,case_id,original,legacy,observed_at,confirmed_at)
      SELECT event_id,'event:' || event_id,to_jsonb(f),true,observed_at,
        CASE WHEN processing_status='matched' THEN created_at END FROM finish_events f
      WHERE source <> 'metadata' ON CONFLICT DO NOTHING`;
}
