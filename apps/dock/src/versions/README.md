# `versions` module

> Status: **started**. A person or an agent with the editor role lists and reads the older versions of a doc or a sheet. The
> owner deletes them, and an admin sets how long they stay. The restore and the names are planned
> ([the plan](../collab/README.md#version-history-plan)).
> Keep this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | The operations of the version history of docs and sheets. The [`collab`](../collab/README.md#version-history-plan) module makes the versions and has the rules for how long they stay. |
| **Owns** | No state. |
| **Depends on** | `platform`, `identity`, `collab` (the versions and the setting), `drive` (the check of the role). |
| **Operations** | `versions.list`, `versions.delete`, `versions.get_settings`, `versions.update_settings` |
| **Data inventory** | None of its own. The versions are in `DocumentDO`, and the setting is in the D1 table `version_settings` ([`collab`](../collab/README.md#data-inventory)). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## Operations

| Operation | Who | What |
| --- | --- | --- |
| `versions.list` | An editor, with `drive.read` or a grant on the item | The versions, newest first, and `max_days` |
| `versions.delete` | The owner, or a manager of the shared drive, with `drive.write` | Deletes 1 to 270 versions. An id that the document does not have changes nothing. `dry_run` changes nothing |
| `versions.get_settings` | Each person | The number of days, or null for no time limit |
| `versions.update_settings` | An owner or an admin of the organization, with a credential that holds each human scope | Changes the number: 7 to 365, or null |

- `docs.get`, `docs.get_image` and `sheets.get` read one version with `version_id`. They then need the editor role, because
  a version can have text that an editor deleted.
- The versions of a file are different. `drive.list_versions` and `drive.restore_version` have them.
- A document in the trash, or in a move to a different drive, gives no history. An agent gets no history of a public
  item.
- `versions.delete` writes an audit line with the number of deleted versions. A call that deletes nothing writes no line.
- `versions.update_settings` writes an audit line with the number of days, or `none`.

Tests: `apps/dock/test/versions.test.ts`, `apps/web/test/versionsModel.test.ts` and `e2e/tests/versionHistory.spec.ts`.
