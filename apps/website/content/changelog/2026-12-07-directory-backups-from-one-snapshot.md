---
title: "The directory in a backup comes from one point in time"
date: 2026-12-07
tag: Changed
---

`asterra backup` now reads the directory from one snapshot. The instance copies the directory at the start of its export, so a change during the backup does not mix two points in time.

- A rebuild of a lost instance thus gets a directory that agrees with itself.
- The instance deletes the copy at the end of the export, or 15 minutes after a backup stops.
- A D1 database that is larger than 512 MiB gets no snapshot, and neither does a directory whose copy fails. The backup then reads the directory live, and warns that it changed during the backup.

Read [Backups](/docs/self-hosting/#backups) for the details.
