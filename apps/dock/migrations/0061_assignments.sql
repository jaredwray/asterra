-- The assignments of threads to agents (assignments.create). A person gives the job on a mail thread or a chat
-- thread to an agent. The agent does the work with its own operations, and reports the links of its work here.
-- The row has ids only: the mailbox or the room has the text of the thread, and decides each access to it.
-- `source_owner_id` is the mailbox of a mail thread, or the room of a chat thread. `source_thread_id` is the id of
-- the mail thread, or the id of the first message of the chat thread. A thread has at most one open assignment.
-- `assignment_steps` is the log of each assignment. `seq` is the order of the lines of one change, which have one `at`.
-- `change_id` is a new id at each change of the row. A log line goes in only with the change of its own batch.
-- The deploy applies the migrations while the Worker from before runs. That Worker does not read the tables.
CREATE TABLE assignments (
	id TEXT PRIMARY KEY,
	kind TEXT NOT NULL CHECK (kind IN ('kickoff')),
	source_kind TEXT NOT NULL CHECK (source_kind IN ('mail_thread', 'chat_thread')),
	source_owner_id TEXT NOT NULL,
	source_thread_id TEXT NOT NULL,
	assignee_id TEXT NOT NULL,
	assigned_by TEXT NOT NULL,
	instructions TEXT,
	state TEXT NOT NULL CHECK (state IN ('open', 'done', 'failed', 'canceled')),
	result_note TEXT,
	draft_id TEXT,
	draft_mailbox_id TEXT,
	event_id TEXT,
	event_calendar_id TEXT,
	agenda_space_id TEXT,
	agenda_item_id TEXT,
	proposed_start TEXT,
	proposed_end TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	closed_at TEXT,
	closed_by TEXT,
	change_id TEXT NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX assignments_open_source ON assignments (source_kind, source_owner_id, source_thread_id)
	WHERE state = 'open';
--> statement-breakpoint
CREATE INDEX assignments_assignee ON assignments (assignee_id, state, created_at);
--> statement-breakpoint
CREATE INDEX assignments_assigned_by ON assignments (assigned_by, state, created_at);
--> statement-breakpoint
CREATE INDEX assignments_source ON assignments (source_kind, source_owner_id, source_thread_id, created_at);
--> statement-breakpoint
-- The view waiting_on_me finds the open assignment of each draft that waits for a decision.
CREATE INDEX assignments_draft ON assignments (draft_id) WHERE state = 'open';
--> statement-breakpoint
CREATE TABLE assignment_steps (
	id TEXT PRIMARY KEY,
	assignment_id TEXT NOT NULL,
	at TEXT NOT NULL,
	seq INTEGER NOT NULL,
	actor_id TEXT NOT NULL,
	action TEXT NOT NULL CHECK (action IN ('created', 'reported', 'time_proposed', 'draft_linked', 'event_linked',
		'agenda_linked', 'done', 'failed', 'canceled')),
	note TEXT
);
--> statement-breakpoint
CREATE INDEX assignment_steps_assignment ON assignment_steps (assignment_id, at, seq, id);
