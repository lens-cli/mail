# Changelog

## 0.2.3 — 2026-12-27

- Remove the legacy direct `POST /api/v1/mail/provision` endpoint; persistent mailboxes are created only through the email-verified request/verify flow.
- Add next-step and error-recovery hints to CLI commands, so agents know what to do next on success, empty results, and failures.

## 0.2.2 — 2026-12-24

- Require verifying an existing email address before creating a persistent mailbox.
- Add `lens-mail setup --email` and `lens-mail setup --verify` flows backed by new provisioning request and verification endpoints.
- Link the verified email to the mailbox and restrict direct provisioning to admin keys.

## 0.2.1 — 2026-11-23

- Add npm keywords for agent email and CLI discovery.

## 0.2.0 — 2026-11-23

- Add temporary receive-only mailboxes with configurable expiration and automatic cleanup.
- Add sender display names for persistent mailboxes.
- Expand mailbox security, authentication checks, and rate limiting.
- Update CLI guidance for profiles, attachments, quarantine, and background polling.

## 0.1.0 — 2026-11-21

- Publish the first Lens Mail CLI version to npm.
