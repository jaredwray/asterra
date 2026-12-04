# `feedback` module

> Status: **started**. The settings in Admin › General, the Feedback button of the web app, attachments
> (screenshots, screen recordings and image files), and a post on the public website for each report exist.
> Keep this README current as the module grows. It is the module's contract.

| | |
| --- | --- |
| **Purpose** | A person reports a bug or sends an idea from the web app. Each report goes to the public website of Asterra as a post. The person completes a human check there, and a maintainer approves the post. Then visitors vote it up or down. |
| **Owns** | D1 tables `feedback_settings`, `feedback_reports` and `feedback_attachments` (migrations `0042` and `0048`). R2 `BLOBS` keys `feedback/<attachment id>`. |
| **Depends on** | `platform`, `identity`. |
| **Operations** | `feedback.get_status`, `feedback.get_settings`, `feedback.update_settings`, `feedback.upload_attachment`, `feedback.delete_attachment`, `feedback.submit` |
| **Data inventory** | See [Data inventory](#data-inventory). Backups: the D1 tables and the R2 keys under `feedback/` are in the backup of the directory ([archive](../archive/README.md)). |

Public surface: `index.ts` only. Other domains must not import files from this folder directly.

## What exists

| File | What |
| --- | --- |
| `settings.ts` | Reads and writes the one row of `feedback_settings`: on or off |
| `website.ts` | `createPost()`: the one outbound call, `POST {FEEDBACK_SITE_URL}/api/feedback/posts` |
| `attachments.ts` | The upload, the check of the type, the public address `/dl/feedback/…`, the removal and the cleanup |
| `handlers.ts` | The six `feedback.*` handlers, the limits and the idempotency of a report |

## Off by default

Feedback is off in a new organization. When it is off, the web app shows no Feedback button, and the server
refuses `feedback.upload_attachment` and `feedback.submit` with `forbidden`. The web app shows the button only when
`feedback.get_status` returns `can_submit: true`. Migration `0048` turns feedback off one time, because the reports
go to a different place than before (the website, not a GitHub repository).

## Settings

Owners and admins turn feedback on or off in **Admin › General** (`feedback.update_settings` with `enabled`).
People without the role, agents and service accounts cannot call the operations: they name `human` only, and each
handler checks the role. The operations audit each refusal. There is no token and no destination to set: the
destination is the constant `FEEDBACK_SITE_URL` of `packages/contracts`.

## Why an outbound call is allowed

The golden rules allow no external runtime services. Feedback does not break that rule:

- Asterra does not depend on the website. Each product works when the website is down or feedback is off.
- The call is optional and off by default. An owner or an admin turns it on.
- The host is a constant (`FEEDBACK_SITE_URL`), and it is a Worker on Cloudflare. Webhooks and link previews are
  the same kind of optional outbound call.

## A report

`feedback.submit` takes the kind (`bug` or `idea`), a title, a description, attachments, the name choice
(`include.name`), and the context of the page. The server builds the post with `buildFeedbackPost` of
`packages/contracts`. The web app uses the same function for its preview, so the person sees the exact post before
they send it. The website validates the post with the same schema (`FeedbackPostInput`).

| Part of the post | Source | Who sees it |
| --- | --- | --- |
| Kind, title, description | The input | Each visitor, after approval |
| Author name | The display name, only when `include.name` is true | Each visitor, after approval |
| Attachments | The public addresses `/dl/feedback/…` of this instance | Each visitor, after approval |
| Asterra version, page kind | From the web app. The page is a kind such as `mail`, never an id or a query string | Each visitor, after approval |
| Instance host, report id | The server takes them from the origin and the report row, never from the input | The maintainers |
| Browser | From the web app, only when the person allows it | The maintainers |

The post never holds the address or the principal id of the person. The report id (`fbr_…`) lets an admin find
the person in `feedback_reports`.

The website answers with a confirmation link (`confirm_url`) and its expiry (48 hours). The answer of
`feedback.submit` has them. The web app shows **Open the website**. On that page, the person reads the post,
completes a Turnstile check, and sends the post for review. A maintainer then publishes or hides it. See
[the website README](../../../website/README.md#feedback).

- **Callers.** Only a person can send a report or upload an attachment (`callers: ["human"]`, scope
  `feedback.write`). An agent reads untrusted mail, and a public post would let a prompt injection publish data.
  A token of a person without `feedback.write` cannot send.
- **Limits.** One person can send 5 reports in one hour and 20 in one day. The organization can send 200 in one
  day. Each report row counts: `pending`, `sent` and `failed`. A failed report also made a request to the website,
  so it gives no free try. Over a limit, the answer is `rate_limited`. The limits are conditions of the one
  statement that writes the row, so requests at the same time cannot pass them. A report with a bad attachment
  makes no row.
- **Idempotency.** The server writes the report row as `pending` before the call to the website, then `sent` or
  `failed`. The same `idempotency_key` returns the stored post and link after `sent`, and tries again after
  `failed`. The new try gets the current time, so it counts in the current hour and day.
  - One key makes at most 3 requests to the website (`attemptsPerReport`). After 3 failures, the same key gets
    `rate_limited`, and the person discards the draft. Thus a website that fails cannot get requests with no end.
  - A new try sends the same report id. The website gives the same post again for the same host and report id, so
    a lost answer makes no second post.
  - After the website made the post, one D1 batch writes `sent` and puts the attachments in the report. The batch
    runs one more time after an error.
  - A `pending` row never tries again. The same key gets `conflict`, and the person discards the draft.
- **Website errors.** The timeout is 10 seconds, and redirects are not followed. Each failure gives `unavailable`
  with a short text. An answer whose `confirm_url` does not start with `{FEEDBACK_SITE_URL}/feedback/confirm?` is a
  failure, so the web app never opens a link to a different page. No log line holds the answer of the website or
  the text of the report.

## Attachments

`feedback.upload_attachment` takes base64 content, at most 10 MiB. The server reads the type from the bytes
(`sniffType`). It accepts PNG, JPEG and WebP images, and WebM and MP4 videos. Each other type gets `invalid`. An
image must also pass `readImageInfo`, with at most 16,384 pixels on a side and 64 million pixels.

Each attachment has a public address: `GET|HEAD /dl/feedback/<attachment id>/<token>`.

- The address works with no sign-in, because each reader of the public post must open it.
- The token is 32 random bytes in base64url. D1 keeps only its SHA-256, and the check is in constant time.
- A wrong id, a wrong token and a row with no bytes in R2 get the same `404`.
- The answer comes from `downloadResponse`: the type that the server found, `nosniff`, the sandbox policy of each
  download, and `private, no-store`. A removal applies at once.
- The address names the host of the instance. An instance behind Cloudflare Access gives links that the
  maintainers and the visitors cannot open.
- An attachment of a sent report goes after 180 days (see [Cleanup](#cleanup)). A post on the website can stay
  longer, and its links then answer `404`.

A person can have at most 10 attachments that no report holds. The upload writes the D1 row first, with the
limit as a condition of the statement, and then puts the bytes in R2. Thus uploads at the same time cannot pass
the limit. If R2 fails, the upload removes the row. One report has at most 5 attachments, and each one
must belong to the person and be in no report yet. The person removes an attachment with
`feedback.delete_attachment`. An owner or an admin can remove each attachment. The answer is `deleted: false` for
an attachment that does not exist or that the caller cannot remove.

## Cleanup

The hourly cron (`runScheduled`) calls `pruneFeedback`:

- An attachment that no report holds goes after 24 hours.
- An attachment of a sent report goes after 180 days.
- A report row goes after 180 days.
- One run removes at most 500 attachments. The bytes go from R2 first, then the rows, with the same age condition.
  If the removal of the rows fails, the next run finds them again, and their addresses already answer `404`.
- A report cannot use an attachment in the last hour before its removal. Thus the cron never removes the bytes of
  an attachment that a report is about to hold.

A directory reset drops the three tables. The bytes of the old attachments stay in R2 with no row, so their
addresses stop at once.

## Data inventory

| State | Where | Notes |
| --- | --- | --- |
| Feedback settings | D1 `feedback_settings` (migrations `0042`, `0048`) | One row: on or off. A directory reset makes a new row with feedback off. The columns `repo_owner`, `repo_name` and `github_token` stay from `0042` for a rollback. The Worker does not use them, and `0048` clears the token |
| Reports | D1 `feedback_reports` | The person, the kind, the state, the post id and the confirmation link of the website with its expiry, the idempotency key, the number of tries. Not the title or the text: the website holds them. The columns `issue_number` and `issue_url` stay from `0042` for a rollback, and the Worker does not use them. Removed after 180 days |
| Attachments | D1 `feedback_attachments` and R2 `BLOBS` `feedback/<attachment id>` | The person, the report, the SHA-256 of the token, the type, the size and the pixels. Removed after 24 hours without a report, or 180 days in a report |
