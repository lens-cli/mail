-- Migration 0007: Verify an external email before provisioning a Lens Mail mailbox
CREATE TABLE IF NOT EXISTS mail_provision_codes (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  display_name TEXT,
  code_hash TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_mail_provision_codes_email ON mail_provision_codes(email, created_at DESC);

ALTER TABLE mailboxes ADD COLUMN verified_email TEXT;
