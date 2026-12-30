# apps/website

> Status: **first layer**. The home page, the docs, the changelog, the newsletter signup, the feedback page and
> the [downloads](#downloads) of the Asterra app work. The
> development instance deploys from `main` to <https://dev.asterra.org>. The release workflow deploys the
> production instance to <https://asterra.org>. The sending of product updates does not exist yet.

The public website of Asterra: one Next.js app that runs as one Cloudflare Worker, on one host. It is not part
of the product. It has its own Worker and its own host, and an Asterra instance does not include it.

## Routes

| Path | Served by |
| --- | --- |
| `/` | The home page. Next, prerendered at build time |
| `/docs/…` | The docs site. docula, static files |
| `/changelog/…` | The changelog. docula, static files, with `changelog.json` |
| `/newsletter/confirm`, `/newsletter/unsubscribe` | The pages of the links in the newsletter mail. Next, prerendered |
| `/api/newsletter/*` | The newsletter API. Next route handlers, with D1 and the `send_email` binding |
| `/feedback`, `/feedback/confirm` | The public list of feedback with the votes, and the page of the human check. Next, prerendered. The data loads from the API |
| `/api/feedback/*` | The feedback API. Next route handlers, with D1 and Turnstile |
| `/download` | The download page of the Asterra app. Next, prerendered from `content/downloads.json` |
| `/download/<version>/<file>` | A file of a release, from the R2 bucket `DOWNLOADS`. `src/download/serve.ts`, before the Next app |
| `/download/update/…` | The update check of the Asterra app. `src/download/update.ts`, before the Next app |
| `/robots.txt`, `/sitemap.xml` | Next metadata routes |
| `/img/*`, `/og.png` | The screenshots as AVIF and WebP, and the Open Graph picture. Static files |
| `/logo.png` | The logo. The README of the npm package `asterra` shows it, so keep this path. A static file |

## How the build works

`pnpm --filter @asterra/website build:worker` (or `pnpm website:build` at the root) runs these steps:

1. `scripts/build-content.ts` (the `content` script):
   - It writes `public/img/<name>-<width>.avif` and `.webp` from `docs/screenshots/*.png`, at the widths in
     `src/lib/media.ts`. It writes `public/og.png` from `docs/screenshots/banner.png`. The source pictures stay
     in `docs/screenshots`, where the root README uses them. A picture that did not change is not encoded again.
   - It writes `public/logo.png` from `docs/brand/asterra-modern-for-light.svg`.
   - It builds the docs and the changelog with docula into `public/docs` and `public/changelog`.
   - It writes `public/_headers` with the hashes of the inline scripts of the docula pages.
2. `opennextjs-cloudflare build` runs `next build` (the `build` script) and bundles the app as a Worker in
   `.open-next/`. Keep the `build` script as `next build`: OpenNext calls it, so a different command recurses.
3. `opennextjs-cloudflare populateCache local` copies the prerendered pages into the static assets. All pages
   are static, so the Next app needs no R2 cache, no KV namespace and no queue (`open-next.config.ts`).

`worker.ts` is the entry of the Worker. It sends the [download routes](#downloads) to `src/download/route.ts`,
and each other path to the handler in `.open-next/worker.js`. The file always exists, so `wrangler types` writes
the same `worker-configuration.d.ts` before and after a build.

The build reads two environment variables: `SITE_URL` (the origin of the links, default `http://localhost:8788`)
and `SITE_INDEXABLE` (`true` lets search engines index the site; any other value adds `X-Robots-Tag: noindex` and
a `robots.txt` that disallows all).

## Run it on your computer

```sh
pnpm install
pnpm --filter @asterra/website build:worker
pnpm --filter @asterra/website migrate:local
pnpm --filter @asterra/website preview --var CRON_SECRET:local-cron-secret-0123456789abcdef
```

Open <http://localhost:8788>. `wrangler dev` simulates D1, the rate limit and the `send_email` binding. The
confirmation mail goes to a file under `.wrangler/tmp/email/`, and the log shows its path. Nothing leaves your
computer.

`pnpm --filter @asterra/website dev` runs `next dev` on the same port, with the same local bindings, for work on
the pages. Run `pnpm --filter @asterra/website content` again after a change to the docs or the changelog.

## Tests

| Test | What it proves |
| --- | --- |
| `test/worker/newsletter.test.ts` (workerd, a real local D1) | Validation, the double opt-in, the tokens, the limits, the honeypot, Turnstile, the Origin check, and the copy in MongoDB (with a stand-in for the collection) |
| `test/worker/feedback.test.ts` (workerd, a real local D1) | A post from `buildFeedbackPost` of the contracts, the human check, the review, the admin token, the public view without the instance facts, the votes (one for each voter, also at the same time), the order and the limits |
| `test/build/docs-links.test.ts` (node) | The link rewrite of the docs: each link goes to a page of the site or to GitHub, and a dead link stops the build |
| `test/build/estimate.test.ts` (node) | The cost estimate equals a calculation by hand, so a unit error in a price does not reach the page |
| `test/build/home-content.test.ts` (node) | Each MCP tool name on the home page is an operation of the registry that an agent can call |
| `test/build/docs-build.test.ts` (node) | The real docula output: one page for each doc, all links under `/docs/` or `/changelog/`, and each `#fragment` exists |
| `test/build/downloads.test.ts` (node) | The refusals of the manifest parser, the version order, the platform detection, the installer pick, and the download page for no release, one release, and a preview build that is not on the page |
| `test/worker/download.test.ts` (workerd, a local R2 bucket) | The file route: the whole file, ranges, `If-None-Match`, `If-Range`, HEAD, the integrity check, the `.sig` and extra files, and the refusals of a file that is not in the manifest |
| `test/worker/update.test.ts` (workerd) | The update route: no update, an update, the rollout bucket, the channel, the target and the bundle, and the refusals of a bad request |
| `e2e/smoke.spec.ts` (Playwright, the built Worker in `wrangler dev`) | The home page, the tabs of the tour, the hash CSP of the docula pages, and the newsletter form |
| `e2e/download.spec.ts` (Playwright, the built Worker in `wrangler dev`) | The download page with no release, and the answers of the file route and the update route in the built Worker |

`pnpm test` at the root runs the first three. Run the smoke tests after a build:

```sh
pnpm --filter @asterra/website exec playwright install chromium
pnpm --filter @asterra/website test:e2e
```

## Newsletter

The signup is a double opt-in. The address gets a mail with a link. The address is on the list only after the
reader opens the link and selects **Confirm**. The page of the link has a button because mail scanners open
links: a link alone must not confirm or remove an address.

| Route | Request | Answers |
| --- | --- | --- |
| `GET /api/newsletter/config` | | `200 { turnstile_site_key }` (null when Turnstile is off) |
| `POST /api/newsletter/subscribe` | `{ email, turnstile_token?, topic? }` | `200 { status: "pending" }`, `400 invalid_request`, `400 invalid_email`, `400 challenge_failed`, `429 rate_limited`, `503 not_configured`, `503 mail_unavailable` |
| `POST /api/newsletter/confirm` | `{ id, exp, token }` | `200 { status: "confirmed" }`, `400 invalid_link`, `410 expired_link`, `429 rate_limited` |
| `POST /api/newsletter/unsubscribe` | `{ id, token }` | `200 { status: "unsubscribed" }`, `400 invalid_link`, `429 rate_limited` |

- Each accepted subscribe gets the same answer, for a new, a pending or a confirmed address. So the API does not
  tell who is on the list.
- A POST with an `Origin` header of a different site gets `403 forbidden`. Each answer has `Cache-Control: no-store`.
- The tokens are HMAC-SHA-256 of the purpose, the row id and, for a confirmation, the expiry, with
  `CRON_SECRET`. A confirmation link works for 48 hours. An unsubscribe link has no expiry. The links use
  `SITE_URL`, never the `Host` header.
- Limits: 5 subscribe requests in 60 seconds from one IP address (the `SUBSCRIBE_LIMIT` binding), and 5 confirm or
  unsubscribe requests in 60 seconds from one IP address (the same binding, with a key of its own), one mail to an
  address in 10 minutes, 5 mails to an address in total, and mails to 200 addresses in 24 hours. At the daily
  cap, each address gets `503 mail_unavailable`. A request body can have 4096 bytes at most, and the read stops
  at that size.
- The form has a honeypot field, `topic`. A request that fills it gets the normal answer, and nothing happens. The
  name is not one that a browser fills from saved data.
- Turnstile is optional. It is on only when the var `TURNSTILE_SITE_KEY` and the secret `TURNSTILE_SECRET_KEY` are
  both set. The form loads the Turnstile script only after the first focus of the address field.

Secrets of the Worker (set them with `wrangler secret put <name> --env development`, and with
`--env production` for the production instance):

| Secret | Use |
| --- | --- |
| `CRON_SECRET` | Required. At least 32 characters. The one shared secret of the Worker: the newsletter signs its links with it, and later features can use it too. Each use must sign a value with its own purpose prefix, and must never send the secret itself. Without it, the newsletter API answers `503 not_configured` |
| `TURNSTILE_SECRET_KEY` | Optional for the newsletter, required for feedback. The secret key of a Turnstile widget |
| `MONGODB_URI` | Optional. The connection string of a MongoDB deployment, for example MongoDB Atlas. When it is set, the list also goes to MongoDB (see below) |
| `FEEDBACK_ADMIN_TOKEN` | Optional. At least 32 characters. The bearer token of the admin API of [feedback](#feedback). Without it, nobody can publish a post |

### The copy in MongoDB

D1 stays the store of the double opt-in, the limits and the claims. When `MONGODB_URI` is set, each change of a
row also goes to the collection `newsletter_subscribers` of the database `asterra-website`
(`src/newsletter/mongo.ts`):

| Change in D1 | Change in MongoDB |
| --- | --- |
| A subscribe | The full row: `_id` (the id of the row), `email`, `status`, `created_at` and `confirmed_at` (BSON dates) |
| A confirm | The full row again, with `status: "confirmed"` |
| An unsubscribe | The document goes, before the row goes from D1 |
| A pending row that is older than 30 days | The document goes, before the row goes from D1 |

- Each write is the full row, and each delete accepts a missing document. So a retry of a request repairs the copy.
- After each write, also a corrective one, the handler reads the row in D1 again. If an unsubscribe removed the row
  during the write, the document goes again. If a confirm changed the row, the new row is written and read again.
- An unsubscribe and the 30-day removal remove the document before and again after the row goes from D1. With the
  read after each write, no order of two requests at the same time leaves an address in MongoDB alone.
- When MongoDB fails, the request answers `503 unavailable`, and no mail goes out. The row in D1 stays, so a retry
  does the change again. An unsubscribe that fails leaves the address in both stores, never in MongoDB alone. This
  order is deliberate: an outage of MongoDB stops unsubscribes, but MongoDB never keeps an address that left.
- D1 is the list of record. The copy can be behind: a reader who gets a 503 at confirm and does not try again stays
  `pending` in MongoDB. The rows that were in D1 before `MONGODB_URI` was set are not in the copy.
- The Worker cannot keep a socket between requests. A request opens one connection at its first change, and closes
  it after the answer. A request that changes nothing opens no connection.
- Mail only to documents with `status: "confirmed"`. A pending document is an address that did not confirm.
- Give the database user of `MONGODB_URI` only `readWrite` on the database `asterra-website`. If MongoDB Atlas
  has an IP access list, allow the egress of Cloudflare Workers.
- With `MONGODB_URI`, the addresses of the readers leave Cloudflare. They go to the MongoDB deployment of the URI.

Vars (in `wrangler.jsonc`): `SITE_URL`, `SITE_INDEXABLE`, `NEWSLETTER_FROM` (`Name <address>`, a sender address of
Email Service) and `TURNSTILE_SITE_KEY`. The development and production instances use one Turnstile widget, so
they have the same `TURNSTILE_SITE_KEY`. Turnstile is on for an instance only after its secret `TURNSTILE_SECRET_KEY`
is set too.

## Feedback

The Feedback button of each Asterra instance sends its reports here (see
[the `feedback` module](../dock/src/feedback/README.md)). A post is public only after two checks: a human check by
the person who sent it, and the approval of a maintainer.

1. The instance sends `POST /api/feedback/posts` with a `FeedbackPostInput` of `@asterra/contracts/feedback-post`.
   The post is `unconfirmed`, and the answer has a confirmation link that works for 48 hours.
2. The person opens the link (`/feedback/confirm`), reads the post, completes Turnstile and selects **Send for
   review**. The post is `review`.
3. A maintainer publishes or hides the post with the admin API. A published post shows at `/feedback`.
4. A visitor votes a post up or down. Before the first vote, the visitor completes Turnstile and gets a voter token.
   The browser keeps it in `localStorage`. Each voter has one vote on each post, and can change or remove it.

| Route | Request | Answers |
| --- | --- | --- |
| `GET /api/feedback/config` | | `200 { enabled, turnstile_site_key }` |
| `POST /api/feedback/posts` | A `FeedbackPostInput` (from an instance, with no `Origin` header) | `201` (new) or `200` (same host and report id) `{ post_id, confirm_url, expires_at }`, `400 invalid_request`, `403 forbidden`, `429 rate_limited`, `503 not_configured` |
| `GET /api/feedback/posts?kind=bug\|idea&sort=top\|new` | Optional header `X-Feedback-Voter` | `200 { voting, turnstile_site_key, posts }`. Each post has the public fields and `my_vote` |
| `POST /api/feedback/preview` | `{ id, exp, t }` | `200 { status, post }`, `400 invalid_link`, `410 expired_link` |
| `POST /api/feedback/confirm` | `{ id, exp, t, turnstile_token }` | `200 { status: "review" }`, `400 challenge_failed`, `400 invalid_link`, `410 expired_link` |
| `POST /api/feedback/voter` | `{ turnstile_token }` | `200 { voter_token }`, `400 challenge_failed`, `429 rate_limited` |
| `POST /api/feedback/vote` | `{ post_id, value: 1 \| -1 \| 0, voter_token }` | `200 { up, down, my_vote }`, `401 invalid_voter`, `404 not_found` (not published), `429 rate_limited` |
| `GET /api/feedback/admin/posts?status=review` | `Authorization: Bearer <FEEDBACK_ADMIN_TOKEN>` | `200 { posts }` with all facts, oldest first. `401 unauthorized`, `503 not_configured` |
| `POST /api/feedback/admin/posts/{id}` | The same header, and `{ action: "publish" \| "hide" \| "delete" }` | `200 { status }`, `400` for a post that did not pass the human check, `404 not_found` |

- **Human check.** Feedback needs Turnstile and `CRON_SECRET`. Without them, the API takes no post and no vote, and
  the list shows the posts with no vote buttons. The confirmation and the voter token use different Turnstile
  actions (`feedback_confirm`, `feedback_voter`), so a token of one form does not pass the other.
- **Tokens.** The confirmation link is an HMAC of `feedback-confirm:<id>:<expiry>`. The voter token is a random
  voter id and an HMAC of `feedback-voter:<id>`, with no expiry. Both use `CRON_SECRET`.
- **Not verified.** Any client can send a post, and the website cannot prove the host and the report id. The
  human check and the review stop spam. The public view never shows the host, the report id or the browser. The
  links of the attachments name the host.
- **Safe display.** The pages show each post as plain text. They never render Markdown or HTML from a post. An
  attachment must be an address `https://<host>/dl/feedback/<id>/<token>` on the host of the post, and it shows as
  a link with `rel="noopener noreferrer nofollow ugc"` and no referrer. The site never loads it as a picture.
- **Limits.** 10 posts in 60 seconds for each instance host, and 10 link or voter requests in 60 seconds for each IP
  address (the `FEEDBACK_LIMIT` binding). 60 votes in 60 seconds for each IP address (`VOTE_LIMIT`). At most 20
  unconfirmed posts of one host in 24 hours, and 1,000 unconfirmed posts in total. An unconfirmed post goes after
  48 hours. A voter can get many tokens with many human checks. The rate limits make that slow.
- **Counts.** Each vote writes the counts again from `feedback_votes` in the same D1 transaction, so votes at the
  same time cannot make them wrong.

Review the posts with the admin API, for example:

```sh
curl -H "Authorization: Bearer $FEEDBACK_ADMIN_TOKEN" "https://dev.asterra.org/api/feedback/admin/posts?status=review"
```

```sh
curl -X POST -H "Authorization: Bearer $FEEDBACK_ADMIN_TOKEN" -H "Content-Type: application/json" -d '{"action":"publish"}' "https://dev.asterra.org/api/feedback/admin/posts/<id>"
```

## Downloads

The website serves the desktop builds of the [Asterra app](../client/README.md#distribution-and-updates). The
files are in the private R2 bucket `DOWNLOADS`. Only the Worker reads them. A preview build has the version
`<version>-<date and time>` and has no tag and no GitHub Release. A release has the tag `client-v<version>` and
a GitHub Release with the same files
([Self-hosting › The Asterra app](../../docs/self-hosting.md#the-asterra-app)).

`content/downloads.json` is the manifest. Git holds it, and the build bundles it. `src/download/manifest.ts`
parses it, and a manifest that is not correct stops the build. Each release has these fields:

| Field | Value |
| --- | --- |
| `version` | A semantic version. The releases are newest first, in strictly descending order |
| `channel` | `stable`, or `preview` for a version with a prerelease part |
| `date` | The release date, `YYYY-MM-DD` |
| `rollout` | 0 to 100: the percent of installed apps that get the update. The download page ignores it |
| `notes` | The URL of the GitHub Release, `https://github.com/jaredwray/asterra/releases/tag/client-v<version>`. A `preview` release can have the commits of its build, `https://github.com/jaredwray/asterra/commits/<commit>` |
| `rollback` | Optional. A reason. It removes the release from the page, the file route and the update check |
| `files` | One entry for each file: `os`, `arch`, `bundle`, `installer`, `name`, `size`, `sha256`, `md5`, `signed` and, for an update file, `sig` |

- The page shows only the newest live `stable` release. It does not show a `preview` release. The file route
  and the update route serve a live `preview` release.
- A file with `installer: true` shows on the page. A file with a `sig` is an update file for the Tauri updater.
  An `app` bundle is never an installer, a `dmg` is always an installer and has no `sig`, and each file that is
  not an installer has a `sig`.
- Each `os`, `arch` and `bundle` is in one file at most. Only macOS can have the arch `universal`.
- The R2 key of a file is `client/<version>/<name>`. `SHA256SUMS` and `THIRD-PARTY-NOTICES.txt` of a release are
  also served.

**Promote a release.** `preview-client.yaml` (a preview build) or `release-client.yaml` (a release) uploads the
files and writes the release entry with `rollout: 0` in its summary. The upload never writes on an object: it stops when a key holds different bytes. Add the entry to the top of `content/downloads.json` in a pull request. The merge deploys the page of the
development instance. A run of the release workflow deploys the page of the production instance.
Then raise `rollout` in steps, each in a pull request.

**Stop a release.** Set `rollout` to 0 to stop the updates. Or give the release a `rollback` reason to also remove
it from the page and the file route. Do not move or delete the entry. Each change is a pull request, and a revert
undoes it. Do not delete the files in R2: a revert serves them again.

**The file route.** `GET` and `HEAD /download/<version>/<file>`:

- It serves only a file of a live release in the manifest, the `.sig` of an update file, and the extra files.
  Each other path gets `404`.
- It refuses an R2 object that does not agree with the manifest, with `500`. The check compares values that R2
  holds for the object. It reads no bytes:
  - The size must be the `size` in the manifest.
  - The MD5 that R2 recorded must be the `md5` in the manifest. R2 records an MD5 for each object that one PUT
    uploaded. `wrangler r2 object put` of the release workflow uploads each file with one PUT (300 MiB at most).
    An object with no recorded MD5, for example a multipart upload, does not pass.
  - A SHA-256 that R2 recorded must be the `sha256` in the manifest. R2 records a SHA-256 only when the upload
    gives one, and `wrangler r2 object put` gives none. Thus in production the check compares the size and the
    MD5.
- The MD5 check finds a wrong or damaged object. It is not a defense against a person who can write to the bucket
  and can make an MD5 collision. `SHA256SUMS`, the SHA-256 on the page and the update signature are the checks
  for that.
- It answers `200`, `206` for one range, `416` for a bad range, and `304` for a matching `If-None-Match`. With
  `If-Range`, a range applies only when the ETag matches. `If-None-Match` comes before `Range`: a matching tag
  with a bad range gets `304`.
- Each answer has `Content-Disposition: attachment`, `Accept-Ranges: bytes`, the ETag of R2 and an immutable
  cache of one year: a version never changes its files.

**The update route.** `GET /download/update/<channel>/<target>/<arch>/<bundle>/<current>?b=<bucket>`:

- The app sends its bucket `b`, a fixed number from 0 to 99. A release is offered only when `b` is less than its
  `rollout`.
- The answer is `200` with `{ version, url, signature, notes, pub_date }`, the newest release of the channel that is
  higher than `current` and has an update file for the target, the arch and the bundle. Else the answer is `204`.
- A bad request gets `400`, and a method other than `GET` gets `405`. Each answer has `Cache-Control: no-store`.

## Docs and changelog

- The docs site publishes the files in `docula/docs.manifest.ts` from where they are. Today these are
  `docs/self-hosting.md`, `docs/app.md`, `docs/agents.md` and `docs/development.md`, and the landing page
  `content/docs/index.md`. To publish a doc, add it to the manifest.
- The build adds the front matter (title, navigation title, description and order) and rewrites the links:
  - A link to a doc of the manifest goes to its page on the site, with the same fragment.
  - A link to a different file of the repository goes to that file on GitHub.
  - A relative picture goes to `/docs/assets/`.
  - A link to a file that does not exist, or out of the repository, stops the build.
  - Links in code stay as they are.
- To add a changelog entry, add `content/changelog/<date>-<slug>.md` with the front matter `title`, `date` and
  `tag` (for example `Added`, `Changed` or `Fixed`).
- `docula/variables.css` and `docula/templates/modern/includes/*.hbs` give the docula pages the colors, the header
  and the footer of the site. The theme choice (System, Light or Dark) uses the same storage key as docula, so the
  home page, the docs and the changelog agree.

## Design

- The tokens are in `app/globals.css`. They follow `apps/web/src/styles.css`, so the site and the app look the
  same: neutral grays, one blue for links, and a dark band for agents. The fonts are the system fonts. The site
  loads no web font.
- The copy of the home page is in `src/content/home.ts`, the price table in `src/content/cost.ts` and the links in
  `src/content/nav.ts`. Write the copy in Simplified Technical English. Each claim must be true for `main`.
- The message: one workspace where people, AI agents and service accounts are all members, fully on Cloudflare in
  your own account, with no fee for each member. The page order: the hero, why, the products, the members band
  (with "What an agent does on day one"), the cost, how it runs, install (the operator CLI, its steps and day two),
  the status, open source and the newsletter.
- The page shows no count of operations. It tells what a member can do, in words.
- The price table adds Google Workspace and Slack for each person, from their list prices on the date in the
  notes. The Asterra row is an estimate, not a measurement: `src/content/estimate.ts` prices the use of a
  "standard user" (10 GB, 1,000 emails sent a year and more) with the list prices of Cloudflare, line by line, and
  the page shows each line. `test/build/estimate.test.ts` holds the totals of a calculation by hand. Update the
  prices, their date and the test together.
- Each picture is a real screenshot of the seed data, also the picture of Meet. The site shows no fake picture
  and no fake video.
- With reduced motion, the logo sheen, the reveal on scroll, the cross-fade and the tour auto-advance are off.

## Security headers

- The Next routes get their headers from `next.config.ts`. The static files get theirs from `public/_headers`.
  `src/lib/security-headers.ts` holds the values for both.
- The docula pages have a strict CSP: `script-src 'self'` and the SHA-256 hash of each inline script.
- The Next routes have `script-src 'self' 'unsafe-inline'`, because the App Router writes inline scripts into each
  prerendered page. A nonce needs dynamic rendering through `proxy.ts`, which OpenNext marks as experimental. The
  pages have no user content and no session, and all other directives are strict.
- The download routes add `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'; sandbox`: a file
  or a JSON answer can run no script and be in no frame.
- The site sets no cookie and loads no tracker. The browser keeps the theme choice and, after a first vote, the
  voter token of feedback.

## Deploy

`.github/workflows/deploy-website-development.yaml` deploys each push to `main` as the Worker
`asterra-website-dev`, at `https://dev.asterra.org`. It builds with `SITE_URL=https://dev.asterra.org`, runs
`wrangler deploy --env development`, applies the D1 migrations and runs `scripts/smoke.ts`. The smoke check sends
no mail. [Self-hosting › The development deploy](../../docs/self-hosting.md#the-development-deploy) lists the
one-time setup.

The `deploy-website` job of `.github/workflows/release.yaml` deploys the production instance: the Worker
`asterra-website`, at `https://asterra.org`. It runs after the Aikido gate and `pnpm verify` pass, at the same
time as the stage of the npm package. It builds with `SITE_URL=https://asterra.org` and `SITE_INDEXABLE=true`,
runs `wrangler deploy --env production`, applies the D1 migrations and runs `scripts/smoke.ts`. It uses the
`production` environment, which has a Cloudflare token of its own.
[Self-hosting › The production website](../../docs/self-hosting.md#the-production-website) lists the one-time
setup.

A push to `main` does not deploy the production instance. A published GitHub Release deploys it. For a change
of the website between two releases, run the release workflow on `main`: that run deploys only the website.

`pnpm website:check` does a dry run of the deploy of each environment, with no credentials. The top level of
`wrangler.jsonc` is for `wrangler dev` and the tests. Its names end in `-local`, so a `wrangler` command
without `--env` cannot change a deployed instance.

## Data inventory

- D1 database `asterra-website` (development: `asterra-website-dev`), binding `DB`. Table
  `newsletter_subscribers`: `id`, `email`, `status` (`pending` or `confirmed`), `created_at`,
  `confirmation_sent_at`, `confirmation_send_count` and `confirmed_at`. One row for each address that asked for
  updates. An unsubscribe deletes the row. A pending row stays 30 days after its last mail. No IP address, no user agent and
  no name is stored.
- Optional: the MongoDB collection `newsletter_subscribers` (database `asterra-website`), when `MONGODB_URI` is
  set. One document for each row of D1: `_id`, `email`, `status`, `created_at` and `confirmed_at`. It is outside
  Cloudflare, so the operator of the site keeps it, and its backups.
- D1 table `feedback_posts` (migration `0002`): one row for each feedback post. The kind, the title, the
  description, the author name (only when the person shared it), the instance host, the report id, the version, the
  page, the browser, the attachment links, the state (`unconfirmed`, `review`, `published` or `hidden`), the times,
  and the vote counts. An unconfirmed post goes after 48 hours. A maintainer deletes a post with the admin API.
- D1 table `feedback_votes`: one row for each vote: the post, a random voter id and the value. No IP address and no
  account is stored. The votes of a post go with the post.
- R2 bucket `asterra-downloads`, binding `DOWNLOADS`: the files of the releases of the Asterra app, at
  `client/<version>/<name>`. The development and production instances read the same bucket. Only
  `preview-client.yaml` and `release-client.yaml` write it, and nothing deletes from it. The bucket has no backup.
  The GitHub Release of a release holds the same files. A new run of `preview-client.yaml` makes the files of a
  new preview build.
- The website has no other persistent state: no KV namespace, no Durable Object and no cookie. The
  browser keeps the theme choice and the voter token of feedback, in `localStorage`.

## Not built yet

- The sending of product updates (campaigns with `List-Unsubscribe`, bounces and complaints), and an admin view.
- Recorded loops of the app in place of some screenshots.
- A rollback when the smoke check fails, and Worker budgets.
- A redirect from `www.asterra.org` to `asterra.org`.
- An upload of the files of the Asterra app to the bucket of each instance. `preview-client.yaml` and
  `release-client.yaml` write one bucket ([Self-hosting › The production website](../../docs/self-hosting.md#the-production-website)).
- A production deploy that keeps the Cloudflare token away from the build: a build job with no token, and a
  deploy job that installs only `wrangler`.
- A resync of the copy in MongoDB from D1, for the rows before `MONGODB_URI` and for a copy that is behind.
- A test of the MongoDB driver in the workerd tests. The pool cannot load the CommonJS driver yet, so only a run of
  the built Worker in `wrangler dev` shows that the driver loads.
- A nonce-based CSP for the Next routes.
- A build attestation of the files of the Asterra app, and a SHA-256 recorded on each R2 object at upload.
