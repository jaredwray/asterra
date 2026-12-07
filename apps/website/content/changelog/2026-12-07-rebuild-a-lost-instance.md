---
title: "Rebuild a lost instance from a backup"
date: 2026-12-07
tag: Added
---

`asterra restore --instance` puts a whole instance back from a backup, into a new install. Use it after the loss of the Cloudflare account or of its data.

- The rebuild puts back the accounts, the mail, the drives with their docs and sheets, the calendars, Chat, team mailboxes, shared drives and the files.
- The new install uses the release of the backup, the old `ENCRYPTION_KEY`, and a `SETUP_TOKEN`. Setup does not run.
- The instance is live only after the last step. If the rebuild stops, run it again: it continues from where it stopped.
- Each person signs in again with their password. The API tokens of the backup work, but each token with `backups.restore` stops.
- If the old `ENCRYPTION_KEY` is lost, `--lost-encryption-key` turns off two-step verification. Then save each sealed secret again in Admin.

Read [Rebuild a lost instance](/docs/self-hosting/#rebuild-a-lost-instance) for the steps.
