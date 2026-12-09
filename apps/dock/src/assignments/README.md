# `assignments` module

> Status: **started**. The first layer exists: a person gives the job on a mail thread or a chat thread to an agent,
> the agent reports its work, and each person who can read the thread sees the result. The first kind of job is
> `kickoff`. Keep this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | Continuity from a request in a thread to its result. A person hands a job to an agent. Each person who can open the thread sees who has the job, what waits on whom, and if the reply and the invitation went out. Asterra keeps the record. Asterra does not run the agent: any connected agent does the work with the operations that it already has. |
| **Owns** | The D1 tables `assignments` and `assignment_steps`. The handlers of `assignments.*`. |
| **Depends on** | `identity` (principals, team mailbox memberships, delegate grants, `PrincipalDO` for the notifications), `mail` (`openMailThread`, `checkMailboxRead`, `draftState`, `waitingDraftsFor`), `chat` (`joinedRoomIds`, `isLiveThreadRoot`, `checkRoomRead`, `roomCallOf`), `calendar` (`invitationStateOf`). |
| **Operations** | `assignments.create`, `assignments.list`, `assignments.get`, `assignments.report`, `assignments.close`, `assignments.cancel`, `assignments.list_for_threads`. |
| **Data inventory** | D1 `assignments` and `assignment_steps` (migration `0061_assignments.sql`), both `"copy"` in `DIRECTORY_BACKUP_TABLES`. A fresh start of the directory (`start_fresh`) drops both tables and replays `0061`. The column `assignment_json` of the table `chat_activity` of `PrincipalDO`, for the notification kinds `mail_assignment` and `chat_assignment` ([identity](../identity/README.md)). No blobs. |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## What exists

| File | What |
| --- | --- |
| `store.ts` | The D1 functions: create (idempotent for each thread), read, list, report, end |
| `access.ts` | The access to the thread of an assignment, and the check that the agent can read the thread |
| `derive.ts` | The output: the summary from the row, and the state of the reply and of the invitation from the mailbox and the calendar |
| `handlers.ts` | The handlers of the seven operations, the audit lines and the notifications |

## The flow of the kind `kickoff`

1. A customer asks for a kickoff in a mail thread or a chat thread.
2. A person selects **Assign to agent** on the thread (`assignments.create`). The agent gets a notification of the
   kind `mail_assignment` or `chat_assignment`, with the state `open`.
3. The agent reads the thread, finds a time (`calendar.find_times`) and reports it (`assignments.report`
   `proposed_time`).
4. The agent writes the agenda in Docs or Drive and reports it (`agenda`).
5. The agent writes the reply with `mail.send` in the mailbox of the thread. The approval rule holds it as a pending
   draft. The agent reports the draft (`draft`). The approvers get the usual `mail_approval` notification.
6. After the approval, the agent adds the event with `calendar.create_event` and reports it (`event`).
7. The agent closes the job (`assignments.close`, `done` or `failed`). The person who gave the job gets a
   notification with the result.

## Where the state lives

- The list of the jobs of an agent goes across mailboxes and rooms, and one record type serves Mail and Chat. So the
  directory (D1) keeps the record, as it keeps the share requests of Drive and the member requests of Chat.
- The row has ids only: no subject, no snippet and no text of the thread. The mailbox or the room of the thread
  still decides each access to the thread, at each read. This keeps the rule "partition by owner": the directory
  owns the record that goes across owners, and the object of the thread decides who sees it.
- A partial unique index lets a thread have at most one open assignment. A second create for the thread returns the
  open assignment with `created: false`.
- The log (`assignment_steps`) has at most `ASSIGNMENT_LIMITS.steps` lines for each assignment. A report and its log
  lines go in one D1 batch, so they go in together or not at all. An end of a job goes in one batch with its line.
- Each change writes a new `change_id` on the row. A log line goes in only when the row has the `change_id` of its
  own batch, so a call that loses a race in the same millisecond adds no line. `seq` orders the lines of one batch,
  which have the same `at`.
- The index `assignments_draft` (partial, open rows) finds the open job of a draft for the view `waiting_on_me`.
- The notifications are best effort. The write has a fixed id (`<assignment id>:assigned`, `<assignment id>:closed`),
  so a second write changes nothing. The D1 row is the truth.

## The state that the server reads at each `assignments.get`

The recorded state (`open`, `done`, `failed`, `canceled`) is what the agent or a person said. The server also reads
the real state of the linked work at each read, and never stores it:

- `reply`: the linked draft as its mailbox has it now (`draftState`): `pending`, `approved`, `rejected`, `canceled`, or
  `unknown` when the mailbox does not have it. A pending draft after its time shows as `rejected`, as the alarm of
  the mailbox ends it, also when the alarm is late. After an approval, the id of the sent message and the delivery counts
  (`queued`, `sent`, `failed`). The read goes to the mailbox object, not to the index `mail_drafts`, because the index
  can be a moment behind.
- `invitation`: the linked event as the calendar of the organizer has it now (`CalendarDO.invitationState`): the
  time, the attendees as counts, and the attendees by mail whose current REQUEST left the outbox. `went_out` is true
  when the event exists, has an attendee, and the current invitation by mail of each address left the outbox. After a
  change of the time, it is false until the updated invitation leaves. The answer has no title and no names,
  so a reader of the thread who cannot read the calendar learns only the time and the counts.
- `waiting_on`: `nobody` after the end, `approval` (with the approvers of the draft) while the reply waits, else
  `assignee`.

`assignments.list` with `include_waiting_on: "true"` adds the same `waiting_on` to each item. Each item can read a
mailbox, so such a page has at most `ASSIGNMENT_LIMITS.derivedPage` (25) items.

Both show. A job that the agent closed as `done` but whose invitation did not go out is visible as such. A mailbox or
a calendar that does not answer gives `unknown` or `exists: null`. It does not fail the call.

## Tracking: the lists of jobs and the markers of threads

A person who gives jobs must know which threads have a job and what each job waits on. Three reads answer this,
each also over REST and MCP:

- **Assigned by me.** `assignments.list` with no source, and `include_waiting_on: "true"`. The web app shows it on
  the Jobs page, with the tabs Open, Closed and All.
- **Waiting on me.** `assignments.list` with `view: "waiting_on_me"`: the open jobs whose reply waits for a
  decision of the caller. The drafts come from `waitingDraftsFor`, the rule of `mail.list_pending_drafts`. The
  mailbox of each draft then tells if it still waits (`waiting_on.kind` is `approval`), and the caller must still
  read the thread. Only a person gets items. The view has no source, no cursor and no other state than `open`, and
  returns at most `limit` items (25 is the default and the most) with `next_cursor: null`. The filters run on
  groups of 25 candidates, newest first, until the view has `limit` items. So drafts that an admin can decide in a
  mailbox that the admin cannot read do not push out a job that the admin can see. The candidates are the open jobs
  of the newest `MAIL_LIMITS.pendingDraftList` (200) drafts that the caller can decide.
- **The marker of a thread.** `assignments.list_for_threads` (GET `/api/v1/assignment-markers`) takes one mailbox
  or one room and at most `ASSIGNMENT_LIMITS.markerThreads` (100) thread ids. It returns the open job of each thread
  that has one: the ids, the agent and the person who gave it, and no text. Each thread with an open job is checked
  as for `assignments.get`, so a deleted thread gives no marker. Each reader of the mailbox or the room
  gets it, so each member of a team mailbox sees which threads an agent has. The web app shows an **Assigned**
  chip on the rows of the thread lists of Mail and Chat.

## Authorization

| Operation | Callers | Scopes (the credential) | Rule |
| --- | --- | --- | --- |
| `assignments.create` | human | `mail.read` + `mail.modify` for a mail thread, `chat.read` + `chat.write` for a chat thread | The caller can change the thread: the mailbox rules of `mail.modify_threads`, or a membership of the room. The assignee is an agent (not a service account, not archived) that can already read the thread. |
| `assignments.list` | human, agent, service | `mail.read` or `chat.read` | With a source: the caller can read the thread. Without: an agent gets its own jobs, a person the jobs that the person gave and whose thread the person can still read (a page can have fewer items than `limit`). Only the kinds of threads whose read scope the credential holds. |
| `assignments.get` | human, agent, service | the read scope of the product of the thread | The agent of the job, or a principal who can read the thread. Else `not_found`. |
| `assignments.report` | agent, service | the read scope of the product of the thread | The agent of the job, while it is open. A linked draft must be a draft that the agent wrote. A linked event must be an event that the agent added, or an event of its own calendar. |
| `assignments.close` | agent, service | the read scope of the product of the thread | The agent of the job, while it is open. |
| `assignments.cancel` | human | as create | A principal who can change the thread, while the job is open. |
| `assignments.list_for_threads` | human, agent, service | `mail.read` for a mailbox, `chat.read` for a room | The caller can list the threads of the mailbox (the rules of `mail.list_threads`) or read the messages of the room (a member, or a public room that is open to the caller). Else `forbidden` or `not_found`, as those operations give. |

- The operations have no scope of their own: `scopes: []` with `anyOfScopes`, as `notifications.*`. The handler
  requires the scope of the product of the thread.
- An agent cannot give or cancel a job (`callers`), so it cannot give a job to itself or move a job to a different
  agent. `report` and `close` never change the assignee.
- A create never gives access. The agent must already be the owner of the mailbox, a member of the team mailbox with
  `mail.read`, a delegate with `mail.read`, or a reader of the room (a member, or a public room that is open to
  agents). The room object decides, not the index of the memberships in the directory, which can be late. Else the call gets `conflict` with the name of the
  operation that gives the access. So an assignment never changes the policy of an agent.
- An id of a job that the caller cannot read gets `not_found`, not `forbidden`.
- A service account can call the operations of an agent, as each agent operation that its scopes allow. It is never
  an assignee, so its own list is empty, and `report` and `close` get `not_found`.
- `instructions`, `result_note` and each note are text of a person or an agent: the output has `untrusted: true`,
  and MCP marks the result as untrusted content. The web app shows them as plain text.
- An agent with old narrow account scopes and no `mail.read` or `chat.read` cannot read the jobs of that product,
  also with a membership.

Each change writes an audit line (`assignments.create`, `.report`, `.close`, `.cancel`).

## Planned

- MCP Events and webhook events `assignment.*`, and a push of its own on `/ws/events`.
- Service accounts as assignees. A hand-off from one agent to a different agent. A reassign by a person.
- More kinds than `kickoff`, steps that a kind requires, due dates, reminders and an expiry.
- An automatic close when the invitation goes out.
- A page of the jobs of the team, an admin view, and search. A subject of the thread on the rows of the Jobs page.
- A check that the draft replies in the thread of the job.
- The removal of the jobs of a deleted thread, mailbox or room. Now a read of such a job gives `not_found` to the
  readers of the thread. The agent can still read its job.
- A liveness check of the notifications of a job.
