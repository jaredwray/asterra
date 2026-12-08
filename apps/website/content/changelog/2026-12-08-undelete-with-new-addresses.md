---
title: "Bring back a deleted person with different addresses"
date: 2026-12-08
tag: Changed
---

`asterra undelete` can now give different addresses to the person or agent that comes back.

- `--address` gives a new primary address. Use it when a new account has the old address.
- `--aliases` gives the aliases, with commas between them. `--aliases ""` gives no aliases.
- The CLI shows the addresses that it sends, and the addresses of the backup that do not come back.

An undelete now also refuses a person or agent whose data was erased. Only a rebuild from a backup brings that data back.

Read [Bring back a deleted person or agent](/docs/self-hosting/#bring-back-a-deleted-person-or-agent) for the steps.
