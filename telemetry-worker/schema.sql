-- D1 schema for the TradeTally error report ingest.
-- No IP addresses, hostnames, or request metadata are stored.

CREATE TABLE IF NOT EXISTS reports (
  install_id TEXT NOT NULL,
  report_date TEXT NOT NULL,
  period_start TEXT NOT NULL,
  received_date TEXT NOT NULL,
  app_version TEXT NOT NULL,
  install_type TEXT NOT NULL,
  node_major INTEGER NOT NULL,
  postgres_major INTEGER,
  platform TEXT NOT NULL,
  arch TEXT NOT NULL,
  error_total INTEGER NOT NULL,
  PRIMARY KEY (install_id, report_date)
);

CREATE INDEX IF NOT EXISTS idx_reports_date ON reports (report_date);

CREATE TABLE IF NOT EXISTS error_counts (
  install_id TEXT NOT NULL,
  report_date TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  app_version TEXT NOT NULL,
  kind TEXT NOT NULL,
  error_name TEXT NOT NULL,
  error_code TEXT,
  http_method TEXT,
  route TEXT,
  status INTEGER,
  frames TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (install_id, report_date, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_error_counts_date ON error_counts (report_date);
CREATE INDEX IF NOT EXISTS idx_error_counts_fingerprint ON error_counts (fingerprint, report_date);
