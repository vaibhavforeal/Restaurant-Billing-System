CREATE TABLE bar_sources (
  id TEXT PRIMARY KEY, state_code TEXT NOT NULL, url TEXT NOT NULL, label TEXT NOT NULL,
  ai INTEGER NOT NULL CHECK(ai IN (0,1)), enabled INTEGER NOT NULL DEFAULT 1,
  creator TEXT NOT NULL REFERENCES staff_users(id), next_check INTEGER NOT NULL,
  checked_at INTEGER, error TEXT, digest TEXT, UNIQUE(state_code,url)
);
CREATE INDEX bar_due ON bar_sources(enabled,next_check);
CREATE TABLE bar_findings (
  id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES bar_sources(id),
  detected_at INTEGER NOT NULL, digest TEXT NOT NULL, excerpt TEXT NOT NULL,
  proposal TEXT, ai_error TEXT, resolved_at INTEGER, resolved_by TEXT REFERENCES staff_users(id)
);
CREATE INDEX bar_inbox ON bar_findings(source_id,resolved_at,detected_at);
CREATE TABLE bar_outlet_reports (
  installation_id TEXT PRIMARY KEY REFERENCES installations(installation_id),
  state_code TEXT NOT NULL, district TEXT, licence_type TEXT, version INTEGER,
  reviewed_version INTEGER, policy_until TEXT, checked_at INTEGER, received_at INTEGER NOT NULL,
  status TEXT NOT NULL
);
CREATE INDEX bar_outlet_state ON bar_outlet_reports(state_code,received_at);
