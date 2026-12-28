# `versions` module

> Status: **started**. A person or an agent with the editor role lists, reads, restores and names the versions of a doc or a
> sheet. The owner deletes them, and an admin sets how long they stay.
> Keep this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | The operations of the version history of docs and sheets. The [`collab`](../collab/README.md#version-history) module makes the versions and has the rules for how long they stay. |
| **Owns** | No state. |
| **Depends on** | `platform`, `identity`, `collab` (the versions and the setting), `drive` (the check of the role, and the write of a doc), `sheets` (the write of a sheet). |
| **Operations** | `versions.list`, `versions.delete`, `versions.restore`, `versions.create`, `versions.update`, `versions.get_settings`, `versions.update_settings` |
| **Data inventory** | None of its own. The versions are in `DocumentDO`, and the setting is in the D1 table `version_settings` ([`collab`](../collab/README.md#data-inventory)). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## Operations

| Operation | Who | What |
| --- | --- | --- |
| `versions.list` | An editor, with `drive.read` or a grant on the item | The versions, newest first, and `max_days` |
| `versions.delete` | The owner, or a manager of the shared drive, with `drive.write` | Deletes 1 to 270 versions. An id that the document does not have changes nothing. `dry_run` changes nothing |
| `versions.restore` | An editor, with `drive.read` and `drive.write` or a grant on the item | Makes the content of a version the current content, with a new revision. `dry_run` changes nothing |
| `versions.create` | An editor, with `drive.read` and `drive.write` or a grant on the item | Makes a version of the current content, with a name |
| `versions.update` | An editor, with `drive.read` and `drive.write` or a grant on the item | Gives a version a name, changes it, or removes it with `null`. `dry_run` changes nothing |
| `versions.get_settings` | Each person | The number of days, or null for no time limit |
| `versions.update_settings` | An owner or an admin of the organization, with a credential that holds each human scope | Changes the number: 7 to 365, or null |

- `docs.get`, `docs.get_image` and `sheets.get` read one version with `version_id`. They then need the editor role, because
  a version can have text that an editor deleted.
- The versions of a file are different. `drive.list_versions` and `drive.restore_version` have them.
- A document in the trash, or in a move to a different drive, gives no history. An agent gets no history of a public
  item.
- `versions.delete` writes an audit line with the number of deleted versions. A call that deletes nothing writes no line.
- `versions.restore` first keeps the current content as a version with the reason `restore`, and returns its id. Many
  restores cannot remove the other versions: the versions with this reason have
  [a small limit of their own](../collab/README.md#how-long-a-version-stays).
  - Each open page of the document gets the change through its socket
    ([`collab`](../collab/README.md#version-history)).
  - `idempotency_key` makes a retry safe for 24 hours. The second call changes nothing, also when the version is gone.
  - With `base_revision`, the call fails with `conflict` when somebody changed the document after that revision.
  - A version with an image that is gone gives `invalid`, and the document does not change.
  - A restore that changes the document writes an audit line and sends `drive.item.updated`.
- **Names.** A version with a name stays until somebody deletes it or removes the name. A document has at most 20 of them,
  with at most 200 different images together. Over a limit, the call gets `invalid`.
  - `versions.create` makes no second version for one revision: the version that exists gets the name. `idempotency_key` makes
    a retry safe for 24 hours, and `base_revision` refuses content that the caller did not read.
  - A version that loses its name can go away at once, when no other rule keeps it. A different version can go away too, for
    example an earlier one of the same day. `deleted_ids` has all of them, also with `dry_run`, and the audit line has the
    number.
  - `versions.create` and each change of a name write an audit line. The content does not change, so no
    `drive.item.updated` goes out.
- `versions.update_settings` writes an audit line with the number of days, or `none`.

Tests: `apps/dock/test/versions.test.ts`, `apps/dock/test/versions-restore.test.ts`, `apps/dock/test/versions-names.test.ts`, `apps/web/test/versionsModel.test.ts` and `e2e/tests/versionHistory.spec.ts`.
