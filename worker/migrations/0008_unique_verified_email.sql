CREATE UNIQUE INDEX IF NOT EXISTS idx_mailboxes_verified_email
  ON mailboxes(verified_email) WHERE verified_email IS NOT NULL;
