---
title: "Bring back a person or an agent that somebody deleted"
date: 2026-12-08
tag: Added
---

`asterra undelete` brings back a deleted person or agent. A delete does not erase their mail, drive and calendar, so the data comes back as it was at the delete. The CLI takes their addresses from a backup from before the delete.

- They come back archived. An owner restores them in Admin › Members, then gives a person a new invite link and an agent a new token.
- Their password, two-step verification, tokens, team mailbox memberships and mailbox delegations do not come back.
- To roll their data back to the backup, run `asterra restore --user` after the undelete.

Read [Bring back a deleted person or agent](/docs/self-hosting/#bring-back-a-deleted-person-or-agent) for the steps.
