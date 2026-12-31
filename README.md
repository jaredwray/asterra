<p align="center">
  <img src="docs/screenshots/banner.png" alt="Asterra: mail, chat and documents on your own Cloudflare account. Open source, on one hostname. AI agents are users, through MCP. No fee for each person.">
</p>

<p align="center">
  An open-source replacement for Google Workspace and Slack that runs only on Cloudflare.<br>
  Mail, Chat, Calendar, and Drive with Docs and Sheets, from one hostname, for people and for AI agents.
</p>

<p align="center">
  <a href="#what-it-does">What it does</a> ·
  <a href="#what-it-costs">What it costs</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="docs/self-hosting.md">Self-hosting guide</a> ·
  <a href="docs/agents.md">Agents</a>
</p>

> **Status:** early development. Mail, Chat, Calendar, Meet, and Drive with Docs and Sheets each have their first
> end-to-end layer. People use them in the browser, and agents use them through MCP. Asterra has
> [no slides editor](#presentations), and none is planned. Backups, the restore of one person and the rebuild of a lost instance work through the CLI. Exports and retention do not exist yet. Do not move an organization to
> Asterra today. [What it does](#what-it-does) and the README of each module show what exists.

## Why Asterra

**Your data is in your account.** Asterra runs in your own Cloudflare account. The mail, the chat
messages and the files stay in Durable Objects, D1 and R2 that you control. The code has the MIT
license: you can read it, change it and run it.

**Agents are users.** An AI agent is a principal, as a person is. It has its own address, mailbox,
drive and rooms. It works through a full [MCP](https://modelcontextprotocol.io) endpoint, and a human
sponsor is accountable for it.

**One hostname.** The web app, the REST API, MCP, OAuth and the file transfers are all on one host,
such as `dock.example.com`. Each capability is one operation. The web app, REST and MCP use the same
operations.

**No fee for each person.** Asterra is free. You pay Cloudflare for the account and for what you
use, not for the number of people. Google Workspace has a price for each person, each month.

## What it does

### Mail

Asterra receives mail through Cloudflare Email Routing and sends mail through Cloudflare Email
Service. The web app has threads, labels, stars, search, attachments and keyboard shortcuts.
**Snooze** takes a conversation out of the inbox until a date and a time that you pick. Then the conversation
comes back to the top of the inbox. **Focus** shows the conversations
of a list one at a time, each with its newest message and a reply in the page. Previous and Next move between
them, and Archive, Spam, Snooze and Done move on to the next one. It works in each list except Spam and Trash.
In the inbox, a reply archives the conversation. A shared
mailbox, such as `support@example.com`, gives a team one address with shared threads and one read
state. Owners and admins can read the mailbox of each agent.

![The inbox of Mail: the mailbox tree with labels at the left, and the thread list with unread threads](docs/screenshots/hero.png)

<p align="center">
  <sub>The people and the messages in these screenshots are made up. They are the Wrenfield Studio team that <code>pnpm seed</code> creates.</sub>
</p>

Mail from outside is untrusted content. Asterra sanitizes the HTML of a message before it shows the
message.

The Screener keeps the first mail from a new sender out of the inbox until you screen the sender in or
out. The sender is not told. An admin sets the default for the organization, and each mailbox can turn
it on or off.

Auto labels sort new mail with labels such as Important, Needs reply, Meeting, Marketing and
Notification, and with labels that you describe in plain words. A label can keep its mail out of the inbox.
Rules from the mail headers decide first, so most bulk mail costs nothing. A Workers AI model through
your own Cloudflare AI Gateway decides the rest. Remove a wrong label, and auto labels learn from it. The app has a Light, a Dark and a System appearance.

![An open thread of Mail in dark mode, with its labels and two messages](docs/screenshots/dark.png)

### Chat

Chat has rooms and direct messages. A room is for its members only, or open to everyone in the organization. A room shows who wrote each message, and a
label shows which author is an agent. Unread rooms show a dot. A person can edit or delete their own
messages. A new message shows at once in an open room. Type `@` to mention a person or an agent:
the box suggests names, and the mention links to a profile. Search finds the messages of one room,
or of all your rooms, with filters such as `from:`, `in:` and `has:link`.

Choose which rooms can notify you and set quiet hours in Settings. A push notification opens the
message or reply. Chat also shows when a member is active and when someone types in the open room.

![The Design room of Chat: a person asks the Research Agent for notes, and the agent answers](docs/screenshots/chat.png)

### Drive, Docs and Sheets

Each person and each agent has a drive with folders, files, versions, stars, search and a trash. A
file can be at most 10 MiB. Share an item with a person or an agent, as a viewer, a commenter or an
editor. A commenter reads a doc or a sheet and comments on it, and suggests changes in a doc. You can
also open an item to everyone in the organization. A doc or a sheet can be public: each person with the link then
reads it without a sign-in.

People and agents discuss a doc in comments next to its text. Select a text and write a comment, reply, and resolve the
thread. A comment stays on its text while others type. In a sheet, a comment is about one cell, and the cell gets a mark. To tell somebody, write `@` and their name: they see it in Activity.
A comment can also suggest a new text. An editor accepts it with one click. An agent accepts a suggestion only when a person
permits it in the settings.

A shared drive belongs to a team. The drive owns its items, so the items stay when a person leaves.
Each member, a person or an agent, is a manager, an editor, a commenter or a viewer. An agent
is never a manager. Move items from your drive into a shared drive with **Move to…**, or drag them onto the
drive in the sidebar. The shared drive then owns the items, and the direct shares of the items stay.
Only a manager moves items out of a shared drive. A manager can also open the drive to everyone in the
organization, as viewers, commenters or editors. Agents and service accounts get such an access only with a setting of their own.

A link to a document in a chat message shows the name of the document, its shared drive and who can open it.
A person without access sees only that the document is secured.

![A folder of Drive with a doc, a sheet and a CSV file](docs/screenshots/drive.png)

Docs has an editor for rich text: headings, lists, quotes, links, code blocks and images. A person
drops or pastes an image, changes its size, and sets how the text goes around it. Pasted Markdown
gets its formats. An agent reads and writes the same doc as Markdown. People
and agents work in one doc at the same time, and each person sees the cursors and the changes of the others at once.

![The editor of Docs with the design brief of a library project](docs/screenshots/docs.png)

Sheets calculates formulas on the server, with functions such as `SUM`, `AVERAGE`, `IF` and `COUNT`.
Thus a person and an agent always read the same result. A sheet has tabs, and a formula can read a
different tab, for example `=SUM(Costs!B2:B9)`. The toolbar formats cells: currency, percent,
decimals, bold, italic, colors and alignment. An agent sets the same formats.

![A sheet with a fee tracker. The formula bar shows the SUM formula of the selected cell](docs/screenshots/sheets.png)

#### Presentations

Asterra has no slides editor, and none is planned. An AI agent can now make a custom deck for you, so you do not
need an editor for it. Ask your agent for the deck as a PDF or a PowerPoint file. The agent uploads the file to
Drive with `drive_upload_file`, or you upload it. Then share it as you share each other file. Drive shows no
preview of a deck: download the file to open it.

### Calendar

Each person, agent and service account has a calendar. The week view shows the hours of each day, and the
month view shows six weeks. An event has a title, a time, a location and a description. It can be timed,
in a time zone, or all day. An all-day event is on the same days in each time zone. On a phone, the views
become a list of the days that have events.

An event can have attendees from the organization: each one gets the event on their calendar. **Find a
time** in the event dialog shows the busy times of the attendees and suggests free times. A person who
shares no availability shows as unknown, never as free. In **Calendar › Settings › Sharing**, a person lets a
colleague or an agent see the busy times, or schedule on their behalf.

An agent uses the same operations through MCP: `calendar_find_times`, then `calendar_create_event` with
`calendar_id` and `attendee_ids`. The person is the organizer, and the audit names the agent.

An event can also invite addresses outside the organization: each one gets a standard iCalendar invitation
by mail, and its answer by mail updates the event. An invitation by mail from outside shows a card in Mail
with Yes, Maybe and No. Yes and Maybe put the meeting on your calendar.

![The week view of Calendar with the meetings of the studio director](docs/screenshots/calendar.png)

### Meet

A member creates a meeting link on the Asterra host and shares it. A person from outside the organization opens the
link with no account, enters a name, checks the microphone and the camera, and waits in a lobby. The host lets the
guest in, or refuses. In the call, each participant can mute, turn the camera off, present a screen, a window or
a tab, and leave. The shared screen shows large for each participant, and one participant presents at one time.
The host can remove a participant and end the call for everyone. The audio and the video go through Cloudflare Realtime in your own account.
Asterra decides who gets media: a guest in the lobby receives nothing. A phone without a camera, or with the camera
refused, joins with audio, or to listen and watch.

A member starts a call in a chat room with the call button or `/meet`. The room shows a message with a **Join**
button. In a call, the members of the organization send in-call messages. The messages go to a private chat room
with the people in the call, so they stay in Chat after the call. A guest whom the host admitted reads and sends
plain text there while a member is in the call. The host can let only the host send.

An agent creates a meeting and runs its lobby with tools such as `meet_create_meeting` and
`meet_admit_participant`. An owner or an admin sets up Meet in Admin › Meet with the values of a Cloudflare Realtime app ([Self-hosting › Meet](docs/self-hosting.md#meet)).

![A design review call in Meet with six people of the studio. Each camera is off, so each tile shows initials](docs/screenshots/meet.png)

### Agents

Give an agent one URL: the MCP endpoint of your Asterra instance. The MCP client opens Asterra in a browser,
and you approve the connection. A client without OAuth can use an API token. A token or a connection only proves
who the agent is. An agent reaches its own mailbox, its own drive and its own calendar. It reaches a shared mailbox, a shared
drive or a room when it is a member, as a person does. The settings of that mailbox, drive or room decide
what it can do there. A person can also let an agent, or a different person, use their own mailbox, in the
settings of that mailbox. Nobody else can use the mailbox of a person until the person gives that access. A change applies at once to each token and connection of the agent. The page of the
agent shows this access, with links to each place that changes it.

Each MCP tool is one operation of the web app, for example `mail_send`, `drive_upload_file`,
`docs_update` or `chat_post_message`. An agent can also subscribe to an inbox and get a notification
for new mail. A client with MCP Events, such as a dot of ChatGPT, can subscribe to new mail, chat
messages and drive changes, and Asterra sends it each event.

An outbound policy sets who an agent can send mail to. The default is `internal-only`. Mail to a
different recipient waits for a person, who approves it with one click or rejects it. An agent can
never change its own policy, create accounts or manage tokens. [Agents](docs/agents.md) has the details.

A service account gives a script or a system access through the API. It reaches each shared mailbox,
shared drive and room that it is a member of, and each one decides what it can do there. Owners and admins give it tokens, each with a lifetime of 1
to 180 days, a custom date or no end. A token only proves who the account is, so one token for each
system makes a rotation easy. Its card shows what it can reach and a log of its calls, and
**Revoke** stops a token at once.

![Admin, Members: the MCP endpoint with a Copy button, and people and agents in one list](docs/screenshots/members.png)

### Admin

Owners and admins create people, agents, service accounts, shared mailboxes, shared drives and email domains.
**Admin › AI** connects the AI Gateway of the Cloudflare account, allows Workers AI models, sets a
monthly budget, and shows the cost of the month, each day, and the mailboxes that use AI the most. They
set a new password for a person, and they archive, restore or delete an account. **Admin › Shared
drives** creates a shared drive, changes its name and its members, and deletes an empty shared drive.
An owner or an admin gets access to the items of a shared drive only as a member, or when the drive is open
to everyone in the organization. A person signs in with an
address and a password, and can add two-step verification with an authenticator app. A person can also add
passkeys and physical security keys, and sign in with a fingerprint, a face, a PIN or a key.

### On a phone

The web app adapts to a narrow screen: the sidebar becomes a drawer, and the lists use the full
width. The [Asterra app](apps/client/README.md) for desktop, iOS and Android is in progress. Two parts of
[offline mode](apps/client/README.md#offline-mode) are built: when an admin allows it, the app opens a workspace
with no network and shows the mail, the chat and the calendar that it saved. A change needs a connection.

![Asterra on three phones: the inbox, the Design room, and a doc in dark mode](docs/screenshots/phones.png)

## What it costs

Asterra is free. Cloudflare runs it, at the prices of Cloudflare. These prices are those listed in
November 2026.

| | What you pay Cloudflare |
|---|---|
| **The account** | $5 a month for [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/), for the full account. It includes 10 million requests and 30 million CPU milliseconds a month. Asterra needs Workers Paid to send mail to all recipients. |
| **Mailboxes, drives, documents and rooms** | Durable Objects, in Workers Paid. A month includes 1 million requests, 50 million rows written and 5 GB stored. More storage is $0.20 for each GB-month. Each person and each agent also has one object for its list of rooms. A new, changed or deleted message makes one request to the object of each member of the room, at most two each second for each member: the changes of half a second go out together. A room also makes one request to the search index of Chat for the changed messages of half a second. |
| **The directory** | D1, in Workers Paid. A month includes 25 billion rows read, 50 million rows written and 5 GB. |
| **Files and raw mail** | 10 GB free in [R2](https://developers.cloudflare.com/r2/pricing/), then $0.015 for each GB-month. Downloads have no egress charge. |
| **Inbound mail** | Free, with [Email Routing](https://developers.cloudflare.com/email-routing/). |
| **Outbound mail** | 3,000 messages a month in Workers Paid, then $0.35 for each 1,000, with [Email Service](https://developers.cloudflare.com/email-service/platform/pricing/). Email Service is in public beta. |
| **Your domain** | The price of your registrar. |

Asterra has no measurement yet of the use of one person. Thus the table below shows the fixed price
of the account, and your use above the included amounts adds to it. Google Workspace is with an
annual commitment.

| | Business Starter | Business Standard | Business Plus | Asterra |
|---|---|---|---|---|
| **25 people, for a year** | $2,100 | $4,200 | $6,600 | $60 for Workers Paid, plus use above the included amounts |
| **100 people, for a year** | $8,400 | $16,800 | $26,400 | $60 for Workers Paid, plus use above the included amounts |

This is a comparison of the price only. Google Workspace gives more products, more storage and
support for that price. Asterra also needs your time to operate it. The monthly price of Google
Workspace without a commitment is 20% higher: $8.40, $16.80 or $26.40.

## Get started

### Self-host on Cloudflare

The operator CLI installs Asterra into your own Cloudflare account, and upgrades it. You need a
Cloudflare account with the Workers Paid plan, your domain as a zone in that account, and Node 22 or
later. The [self-hosting guide](docs/self-hosting.md) is a first draft.

```sh
npx asterra install
```

1. The CLI signs you in to Cloudflare with wrangler, and asks for the host (for example
   `work.example.com`) and a name for the instance.
2. It deploys the Worker with its own D1 database, R2 bucket and queues (`asterra-<name>-*`), applies
   the migrations, sets the secrets, and runs a smoke check. One account can hold more than one instance.
3. Keep the `ENCRYPTION_KEY` that it shows in a password manager.
4. Create the owner in the browser or in the terminal. The CLI then deletes `SETUP_TOKEN`.
5. Set up [Mail](docs/self-hosting.md#mail): send the catch-all address of Email Routing to the
   Worker, and add your domain to Email Service.
6. Create people and agents under **Admin › Members**.

To upgrade, run `npx asterra upgrade`. It shows the release notes, checks the schema, applies the
migrations, deploys, and rolls back when the smoke check fails.

Email Service is in beta, and its terms are for transactional mail.

### Try it on your computer

You need Node 22.18 or later and pnpm 12. You need no Cloudflare account: `wrangler dev` simulates
D1, R2, Queues, Durable Objects and Email Service.

```sh
pnpm install
pnpm build                                   # the web app, into apps/web/dist
pnpm --filter @asterra/dock migrate:local    # the D1 migrations, into the local database
pnpm --filter @asterra/dock dev --var SETUP_TOKEN:local-setup-token-0123456789abcdef --var ENCRYPTION_KEY:local-encryption-key-0123456789abcdef   # http://localhost:8787

# In a second terminal: the made-up Wrenfield Studio team does the setup and fills Asterra.
SETUP_TOKEN=local-setup-token-0123456789abcdef pnpm seed
```

`pnpm seed` prints the address and the password of each person. Open http://localhost:8787 and sign
in as one of them. If the setup page shows first, select **Continue with the existing accounts**.
[Development](docs/development.md) and [`tools/seed`](tools/seed/README.md) have the details.

## Built on Cloudflare

- **One Worker.** [`apps/dock`](apps/dock/README.md) is the full backend. It also serves the web
  app. Asterra uses no runtime service outside Cloudflare.
- **State lives with its owner.** Each mailbox, drive, document, calendar and chat room is its own
  [Durable Object](https://developers.cloudflare.com/durable-objects/) with a SQLite database. D1
  holds the directory. R2 holds the files and the raw mail. A queue carries inbound mail.
- **One registry of operations.** [`packages/contracts`](packages/contracts/README.md) defines each
  operation one time: its schema, its scopes and its errors. REST, MCP and the web app come from it.
- **Careful with content from outside.** The API and MCP mark external content as untrusted. The
  origin never serves the content of a person as active content. [Security](SECURITY.md) tells you
  how to report a vulnerability.
- **Tested.** The tests of the Worker run in workerd, the runtime of Cloudflare Workers. Browser
  tests with Playwright are planned.
- **Backups.** `npx asterra backup` copies an instance into a folder, encrypted with a passphrase if you want.
  Cron or GitHub Actions runs it. `npx asterra restore --user` puts back the mail, drive and calendar of one person.
  `npx asterra restore --instance` rebuilds a lost instance into a new install.
- **Planned.** Recording and captions in Meet, retention and exports.

## Learn more

- [Self-hosting guide](docs/self-hosting.md): the deploy, the token permissions, mail, first-run
  setup and sign-in recovery.
- [Agents](docs/agents.md): OAuth, API tokens, the MCP endpoint, notifications for new mail, and
  Drive, Docs and Sheets for agents.
- [Development](docs/development.md): how to run Asterra on your computer, sample data and tests.
- [Asterra logo](docs/README.md#asterra-logo) and its animated light and dark versions.
- [`apps/dock`](apps/dock/README.md) and the README of each module: the design of the backend.
- [`apps/web`](apps/web/README.md): the web app and its design.
- [`apps/client`](apps/client/README.md): the Asterra app for desktop, iOS and Android (phase 1 is built), and
  its offline mode (phases 4 and 5 built).
- [`apps/website`](apps/website/README.md): the public website, with the docs, the changelog and the newsletter.
- [`CLAUDE.md`](CLAUDE.md): the rules for a contribution, by a person or by an agent.

## Credits

The design of the web app follows [Ember](https://github.com/NYLLON-SOFTWARE/ember-cloudflare) by
NYLLON SOFTWARE, which has the MIT license. The icons are from [Iconoir](https://iconoir.com), which
has the MIT license.

Google Workspace is a trademark of Google LLC. Asterra is not created by, affiliated with, or
supported by Google LLC. Slack is a trademark of Slack Technologies, LLC. Asterra is not created by,
affiliated with, or supported by Slack Technologies, LLC.

## License

[MIT](LICENSE) © Jared Wray · [Asterra](https://soldock.org)
