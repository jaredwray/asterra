# Self-hosting Asterra

> Status: **first draft**. It grows as features are added. Later, it becomes part of the docs site.

Asterra runs only on Cloudflare. An instance is one dock Worker, with its own D1 database, R2 bucket and
queues, in a Cloudflare account. The operator CLI ([`tools/cli`](../tools/cli/README.md)) installs an
instance and upgrades it:

```sh
npx asterra install
npx asterra upgrade
```

One Cloudflare account can hold more than one instance. Each instance has a name. The Cloudflare name of
each of its resources starts with `asterra-<name>`.

This project runs one instance of its own, the development instance. GitHub Actions upgrades it with the
same CLI. No developer computer or agent session holds its Cloudflare token.

| Instance | Worker | Host | Upgraded by |
| --- | --- | --- | --- |
| `development` | `soldock-dock-dev` | `work.asterra.org` (alias host: `work.soldock.org`) | [`deploy-development.yaml`](../.github/workflows/deploy-development.yaml), on each push to `main` |

The development instance is older than the CLI. It keeps the resource names `soldock-directory`,
`soldock-blobs` and `soldock-*` for the queues, so upgrades reach the same mailboxes, files, and queues.
Existing session cookies and browser storage keys still work after the upgrade.

The domains in this document are the domains of this instance. On your own instance, use your own
domains.

The development instance is also the project's own Asterra instance: the team uses it for its mail on
`soldock.org`. So its data stays from one deploy to the next. A D1 migration removes only a column that
the old Worker and the new Worker do not use, and a deploy never deletes a mailbox. Each Worker serves only
its custom domain. `workers.dev` and Preview URLs are off, because each one is a second origin with the
same data.

## Install with the CLI

### Prerequisites

- A Cloudflare account with the Workers Paid plan.
- The domain of the instance as a zone in that account. The host of the instance (for example
  `work.example.com`) must have no DNS record. The deploy makes its DNS record and its certificate, and
  replaces a record that conflicts. So do not use this name for a different service. `install` looks up
  the host in DNS, and refuses a host that has records. `--replace-dns` permits such a host.
- Node.js 22 or later, on a trusted computer. Do not run the CLI in an agent session: it signs in to your
  Cloudflare account.
- wrangler 4. The CLI uses a compatible wrangler on `PATH`. If it finds none, it offers to install the
  tested version into its cache folder (about 130 MB). It does not install wrangler globally. On Windows,
  the CLI uses only the copy in its cache folder.

### Steps

1. Run `npx asterra install`.
2. Sign in. If wrangler has no login, the CLI offers `wrangler login`, which opens your browser. Over SSH,
   it uses `wrangler login --device`, which shows a code to enter on any device. If the login has more
   than one account, choose the account. The CLI shows the account name before it changes anything.
3. Enter the host of the instance, for example `work.example.com`.
4. Enter the name of the instance. The CLI suggests the name of the domain (`work.rivus.com` gives
   `rivus`). A name has lowercase letters, digits and hyphens, and 30 characters or fewer.
5. Read the plan, and confirm it. The CLI then does these steps:
   - It deploys the Worker. The deploy makes the D1 database, the R2 bucket and the queues, and attaches
     the custom domain.
   - It applies the D1 migrations.
   - It sets the Worker secrets `SETUP_TOKEN` and `ENCRYPTION_KEY`, and shows `ENCRYPTION_KEY`.
   - It runs the smoke check. A new host can take some minutes to answer, so the first request waits up
     to five minutes.
6. Keep `ENCRYPTION_KEY` in a password manager. Cloudflare does not show a secret again, and a restore
   needs the key. The Worker uses the key to encrypt the secrets that it keeps in D1
   ([Encryption of stored secrets](#encryption-of-stored-secrets)).
7. Create the owner. The CLI asks where:
   - In the browser: the CLI shows `SETUP_TOKEN` and waits. Open the host, enter the token, and create
     the owner.
   - In the terminal: the CLI asks for the name, the address and the password of the owner. The domain
     of the address is the first mail domain. Setup creates no API token. Sign in at the host to create
     tokens.

   When the owner exists, the CLI deletes `SETUP_TOKEN`, because a valid token turns on **Start fresh**,
   which deletes the directory.
8. Do the [Mail](#mail) steps.

The names of an instance:

| Resource | Name |
| --- | --- |
| Worker | `asterra-<name>` |
| D1 database | `asterra-<name>-directory` |
| R2 bucket | `asterra-<name>-blobs` |
| Queues | `asterra-<name>-mail-inbound`, `-mail-inbound-dlq`, `-webhooks`, `-webhooks-dlq`, `-chat-previews`, `-chat-push`, `-mail-autolabel` |
| Durable Objects | No name. They belong to the Worker, so each instance has its own. |

`install` refuses a name whose D1 database or Worker exists in the account. No flag changes that. Use
`upgrade` for that instance.

### Install without questions

With `--yes`, or without a terminal, the CLI asks nothing. Give each answer with a flag. New secrets go
to a new file (mode 0600), never to the log. The CLI makes the file before it changes anything, so the
file must not exist.

The CLI reads `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID` and `ASTERRA_OWNER_PASSWORD` from the
environment. Do not write a secret value in a command: the shell keeps a history of commands. In CI, set
the variables from the secret store of the CI system. On a computer, read each value without an echo:

```sh
read -rs CLOUDFLARE_API_TOKEN && export CLOUDFLARE_API_TOKEN
read -rs ASTERRA_OWNER_PASSWORD && export ASTERRA_OWNER_PASSWORD
export CLOUDFLARE_ACCOUNT_ID=<account id>    # an identifier, not a secret

npx asterra install --yes --name rivus --hostname work.rivus.com --secrets-out ./rivus-secrets.env \
  --owner-name "Your Name" --owner-address you@rivus.com

unset CLOUDFLARE_API_TOKEN ASTERRA_OWNER_PASSWORD
```

The file then holds `ENCRYPTION_KEY`. Move the value to a password manager, and delete the file. Setup
creates no API token: sign in at the host, and create tokens in **Settings › API tokens**.

Without `--owner-name` and `--owner-address`, the file holds `ENCRYPTION_KEY` and `SETUP_TOKEN`. Create
the owner in the browser, then delete the token with `npx asterra secrets clear-setup-token --name rivus`.

## Upgrade

Run `npx asterra upgrade`. To install a specific release, run `npx asterra@<version> upgrade`. The CLI
does these steps:

1. It finds the instances of the account by their D1 database, and asks which one. `--name` gives the
   answer.
2. It reads the host of the instance from the running version. Each deploy of the CLI stores the host. An
   instance without a stored host needs `--hostname`. A `--hostname` that is not the stored host needs
   `--change-hostname`, also with `--yes`: the deploy takes the new host from the Worker that has it.
3. It shows the release notes from GitHub Releases, for each release after the running release. A run
   without questions shows only the link.
4. It compares the migrations of the database with the release. It refuses a database with a migration
   that the release does not know: that is a downgrade. It also refuses a database that is older than the
   release allows, and names the release to install first.
5. It applies the new migrations before the deploy. A migration only adds, or removes what the running
   Worker does not use, so the running Worker keeps working on the new schema.
6. It deploys, and runs the smoke check. If the check fails, it rolls back to the version from before the
   upgrade. `--no-rollback` keeps the new version. A rollback never reverts a migration: the earlier
   Worker works on the new schema.
7. It checks that `ENCRYPTION_KEY` exists. On a terminal, it offers to make the key. Without a terminal,
   it shows a warning.

In GitHub Actions, `upgrade` writes `url`, `version` and `result` to `GITHUB_OUTPUT`. `result` is `passed`,
`rolled_back`, or `failed` (the CLI did not roll back).

More commands:

| Command | What it does |
| --- | --- |
| `npx asterra status` | Shows the running release, the host, the migrations, the upgrade of this CLI, and the secret names |
| `npx asterra rollback` | Sends the traffic back to the newest version of the release before the running release |
| `npx asterra secrets setup-token` | Makes a new `SETUP_TOKEN`, for example for **Start fresh** |
| `npx asterra secrets clear-setup-token` | Deletes `SETUP_TOKEN` |
| `npx asterra smoke <url>` | Runs the smoke check against a host |

A secret change makes a new Worker version with the same code. So `rollback` does not go to the version
before the running version: that version can be the same release with an earlier `SETUP_TOKEN`, or without
`ENCRYPTION_KEY`. It goes to the newest version from before the deploy of the running release, and shows
the two versions with their releases. A Worker version holds its secrets. If the secret names of the two
versions are different, `rollback` tells the difference and asks. A run without questions then refuses.

An instance from before the CLI needs its prefix and its Worker name, for example
`--prefix soldock --worker-name soldock-dock-dev`. Give the two flags together, and not with `--name`.
For an instance of the CLI, give only `--name`: its Worker is always `asterra-<name>`.

## Several instances in one account

- Each instance has its own Worker, database, bucket and queues, so the data stays apart.
- Each instance needs its own mail domain, because Email Routing has one catch-all for each zone.
- A token or a login for the account can change each instance in it. To keep instances apart from each
  other, use one account for each instance.

## GitHub setup

This section is for the repository of this project. Do these steps in this order. Do steps 1 to 3 before
you merge a workflow that names an environment. A run that names a missing environment makes GitHub
create it with no rules.

1. Protect `main` with a branch ruleset named `Pull requests required`:
   - pull requests required, with force-push and deletion blocked
   - the `verify` check required
   - code-owner review required, with the repository owner as a bypass actor for pull requests only
2. Create the `development` environment (**Settings › Environments**). Set its deployment branches
   to `main` only. If it exists already, set the branch rule before you add a secret. If a
   `staging` environment exists, move its secrets and variables to `development`, then delete
   `staging`. No environment may hold a token that no workflow uses.
3. Create the `release` environment and the `production` environment. `production` is for the website
   only: this project does not have a production instance of Asterra. Set the deployment branches and
   tags of each to **Selected branches and tags**: the branch `main` and the tag pattern `v*`. A published
   GitHub Release runs `release.yaml` on its tag, so these two environments must accept that tag. Add the
   tag pattern only after the `Tags only by admins` ruleset is active ([Workflow rules](#workflow-rules)).
   Also create the `client-release` environment for the [Asterra app](#the-asterra-app). Set its deployment
   branches to `main` only.
4. Read each workflow on `main` against the [workflow rules](#workflow-rules).
5. Add these **environment** secrets to `development`. Do not add them as repository secrets.
   - `CLOUDFLARE_API_TOKEN`: see [Token permissions](#token-permissions).
   - `CLOUDFLARE_ACCOUNT_ID`: the development account ID. Find it on the account home page of the
     dashboard, or in the dashboard URL after `dash.cloudflare.com/`.
6. For [Releases](#releases), set up npm trusted publishing. npm can set it up only for a package that
   exists, so publish the first version of `asterra` by hand:
   1. On a trusted computer, check out the `main` commit that has the release version in
      `tools/cli/package.json`.
   2. Run `pnpm install --frozen-lockfile` and `pnpm verify`. `pnpm verify` builds the release bundle.
   3. Run `pnpm --filter asterra build`.
   4. In `tools/cli`, run `npm publish --provenance=false`. The manifest asks for provenance, and npm
      can make a provenance statement only in CI. So this one publish has no provenance.

   Then, on npmjs.com, open the package **Settings › Trusted publishing**. Add GitHub Actions with the
   repository `jaredwray/asterra`, the workflow `release.yaml` and the environment `release`. Permit it to
   stage only, not to publish. The names must agree exactly with the run, or the stage fails. The release
   workflow then needs no npm token. Then do these steps:
   1. In the package **Settings**, select **Require two-factor authentication and disallow tokens**. The
      trusted publisher is then the only automated path to npm, and it can only stage.
   2. Connect [Drydock](https://drydock.org/docs): give its organization a granular npm token with read-only
      access to the package. Drydock compares each staged file with the last published version.
   3. Do the remaining steps of this list. Then publish a GitHub Release with the tag `v<version>` on that
      commit. The run finds that version on npm, stages nothing, and deploys the website.
7. For the Aikido gate of [Releases](#releases), make an API key in Aikido (**Settings › Integrations ›
   Continuous Integration**). Add it to the `release` environment as the secret `AIKIDO_CLIENT_API_KEY`. The
   key gives no publish rights. The `release` environment has no other secret. `release-client.yaml` uses
   the same key for the gate of a release of the Asterra app.
8. For the production website, add the secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` to the
   `production` environment. See [The production website](#the-production-website).

## Workflow rules

These rules apply to each workflow that uses a deployment environment or a `CLOUDFLARE_*` secret.
Read each change to such a workflow against these rules before you merge it.

- Each environment accepts deployments from `main` only. The `release` and `production` environments
  also accept the tag pattern `v*`, for `release.yaml`.
- The workflow uses only these triggers:
  - `push` with `branches: [main]` and no `tags`
  - `workflow_dispatch`. It gets the secrets only when it runs `main`, because of the branch rule.
  - `schedule`. It always runs the default branch.
  - `release` with `types: [published]`, in `release.yaml` only. See the rules below.
- Do not use other triggers, for example `pull_request`, `pull_request_target`, `workflow_run`,
  `issue_comment`, `issues` or `repository_dispatch`. Some of these run in the context of the
  default branch with a payload that an attacker controls.
- A published release runs the workflow file of the commit of its tag, with the secrets of each environment
  that accepts the tag. So these rules apply to the `release` trigger:
  - The `Tags only by admins` ruleset is active: only a repository admin can make a tag. Without it, a
    person with write access can put a tag `v*` on a commit that is not on `main`, with a changed workflow,
    and that run gets the secrets. The ruleset is part of the repository lockdown
    ([`DEFENSE_IN_DEPTH.md`](../DEFENSE_IN_DEPTH.md), § 7). The ruleset is active as of 2026-12-15.
  - Only the `release` and `production` environments accept a tag, and only the pattern `v*`.
  - The workflow stops when the tag is not `v<version>` or its commit is not on `main`. This check finds an
    error of a person. It is not a protection: a changed workflow can remove it.
  - The tag ruleset does not control who publishes a GitHub Release for a tag that exists. A person with
    write access can do that, and the run deploys the website of that tag. The workflow stops such a run
    when the version of the tag is not the version of `main`, so an earlier release cannot deploy its old
    website. A person with write access can also use **Run workflow** on `main`. If the repository has
    such a person who must not deploy, add **Required reviewers** to the two environments. Each run then
    waits for an approval.
- A reusable workflow (`workflow_call`) gets the event and the ref of its caller. Check its
  `environment:` against the triggers of the caller.
- Each `actions/checkout` sets `persist-credentials: false`, and uses no `ref:` other than
  `${{ github.sha }}`.
- Dispatch inputs are typed (`choice`, or validated). Pass them to steps through `env:`. Do not put
  them directly into `run:`.

## Token permissions

A person signs in with `wrangler login`. A token is for CI and for runs without a login. Make one API
token for each account (**My Profile › API Tokens › Create Token**). Limit it to the account and the zone
of the instance.

| Use | Permissions |
| --- | --- |
| `asterra install` and `asterra upgrade` (and `deploy-development.yaml`) | Account › Workers Scripts: Edit, Account › Account Settings: Read, Account › D1: Edit, Account › Workers R2 Storage: Edit and Account › Queues: Edit (the deploy makes the D1 database, the R2 bucket and the queues, and the CLI applies the D1 migrations). Zone › Workers Routes: Edit on the zone of the host (the deploy attaches the custom domain). The Cloudflare API reference names only Workers Scripts for custom domains. If the deploy fails on the custom domain with an authentication error, add Zone › DNS: Edit on the zone and record it here. If the deploy of the `send_email` binding needs an Email Service permission, add it and record it here |
| `deploy-website-development.yaml` | Account › Workers Scripts: Edit, Account › Account Settings: Read, Account › D1: Edit and Account › Workers R2 Storage: Edit (the deploy makes the D1 database `asterra-website-dev`, binds the R2 bucket `asterra-downloads`, and the workflow applies the D1 migrations). Zone › Workers Routes: Edit on the zone `asterra.org` (the deploy attaches the custom domain `dev.asterra.org`). So the zone resources of the development token include `asterra.org` as well as `soldock.org`. If the deploy fails on the custom domain with an authentication error, add Zone › DNS: Edit on `asterra.org` and record it here. If the deploy of the `send_email` binding needs an Email Service permission, add it and record it here |
| `release.yaml`, job `deploy-website` (environment `production`) | The permissions of `deploy-website-development.yaml`, for the D1 database `asterra-website`, the R2 bucket `asterra-downloads` and the custom domain `asterra.org`. Make a separate token: do not use the development token |
| `preview-client.yaml` and `release-client.yaml` (environment `client-downloads`) | Account › Workers R2 Storage: Edit, for the bucket of the downloads only (`wrangler r2 object put`). Make a separate token: the release job gets no other Cloudflare permission |
| `asterra status`, `asterra rollback` and `asterra secrets` | A part of the permissions of `upgrade`. Use the same token |
| Inbound mail routing through the API (not built yet) | Also DNS edit and Email Routing rules edit on the mail zone |

Use a custom token, not a template: the templates give more than these permissions. If a run
shows that wrangler needs one more permission, add it to the token and to this table. When a change
adds a binding, it adds the permission to this table too.

When the token has no permission for a request, the CLI shows `Authentication error [code: 10000]` and
the path of the request. The path names the product, for example `/d1/database/` for D1. Add the
permission of that product to the token, then run the command again.

The default scopes of `wrangler login` include Workers, Workers routes, D1, Queues, zone read, Email
Routing and Email Sending. The list has no separate R2 scope. If a login cannot make the R2 bucket, record
it here.

## The development deploy

The development instance has its own Cloudflare account, with the Workers Paid plan. Keep it apart from
each other instance, because the API permissions for Workers, D1, R2, KV and Queues apply to the whole
account. A leaked development token must not reach a different instance.

- The mail domain `soldock.org` is an apex zone in the development account. It is also the public
  domain of the project, so the development account controls its DNS. When inbound mail is added, the
  development token can edit that DNS. So a blocklist entry or a spam complaint from a test affects the
  public domain. To decrease this risk:
  - Publish DMARC `p=quarantine` or stricter before the first send.
  - Turn on DNSSEC in the development account.
  - Turn on Cloudflare notifications for DNS and Worker route changes in the development account.
  - Send test mail only to seed accounts, inside the Email Service quota.
- `work.asterra.org` and `work.soldock.org` have no DNS records of their own. The deploy attaches the two
  custom domains to the Worker and makes their DNS records and certificates. So do not use these names for
  a different service. The zone `asterra.org` must be in the development account (see below).
- `work.asterra.org` is the host of the development instance. `work.soldock.org` was the host before. It
  is now an alias host: the Worker redirects each request to it (308, same path and query) to
  `https://work.asterra.org`, so old links still work and the instance keeps one origin. The data on the
  server does not change. Change the URL of each MCP client, API client and webhook sender to
  `https://work.asterra.org`: many clients do not follow a redirect to a different host, or drop the
  credential on it.
- The browser keeps some data for each host. After the move, the app cannot open on `work.soldock.org`, so
  this data stays there:
  - The session cookie. Each person signs in again one time.
  - The Chat messages that wait for the server (IndexedDB `soldock-chat`) and the Chat drafts. Send them
    before the move: after it, they are not sent.
  - Small settings: recent searches, frequent emoji, collapsed labels and the appearance.
  - A tab that is open on `work.soldock.org` stops: its API calls get a redirect to a different origin,
    and the browser blocks them. Reload the tab on `work.asterra.org`.
  - The Chat notifications of the browser on `work.soldock.org` continue until its session ends, and the
    person cannot turn them off there. If the person also turns on notifications on `work.asterra.org`,
    each message shows two times.

The workflow:

- Each push to `main` runs `deploy-development.yaml`. It builds the release bundle and runs
  `asterra upgrade --yes --prefix soldock --worker-name soldock-dock-dev --hostname work.asterra.org
  --alias-hostname work.soldock.org --change-hostname`. `--change-hostname` permits the move from
  `work.soldock.org`. Keep it: after a rollback to a version from before the move, the next run moves the
  host again.
  To run it again, open **Actions › deploy-development › Run workflow** and select `main`.
- Until the secrets exist, the run stops at its first step, and the error names each missing secret.
- The CLI runs the smoke check against `https://work.asterra.org`, and checks that `https://work.soldock.org`
  redirects to it. If it fails, the CLI rolls back to
  the earlier version, and the run fails. The job summary shows the result that the CLI wrote: `passed`,
  `rolled_back` or `failed`. The job summary and the `development` environment page show the host.
- With the token and the account id of the environment, the CLI does not call `wrangler whoami`. So the
  token needs no permission to read its user.
- A run without questions does not make `ENCRYPTION_KEY`, because nobody would see the key. Make it one
  time on a trusted computer, for example with `openssl rand -base64 32 | tr '+/' '-_' | tr -d '='`.
  Add it as the secret `ENCRYPTION_KEY` of `soldock-dock-dev` in the dashboard (**Workers & Pages ›**
  the Worker **› Settings › Variables and Secrets**), and keep a copy in your secret store.
- Each push to `main` also runs `deploy-website-development.yaml`. It builds `apps/website` and deploys it as the
  Worker `asterra-website-dev` at `https://dev.asterra.org`. Then it applies the D1 migrations of the website and
  runs `apps/website/scripts/smoke.ts`. The job uses the same `development` environment and secrets. It has no
  rollback yet: a failed smoke check fails the run.
- The zone `asterra.org` must be in the development account. `dev.asterra.org` has no DNS record of its own: the
  deploy attaches it to the Worker and makes its DNS record and certificate.
- The newsletter of the website needs one Worker secret, set one time on a trusted computer:
  `pnpm --filter @asterra/website exec wrangler secret put CRON_SECRET --env development`. Use at least 32
  random characters, for example from `openssl rand -base64 32`. Until it exists, the newsletter answers
  `503 not_configured`, and the smoke check of the website fails.
- The confirmation mail of the newsletter goes from `NEWSLETTER_FROM` (`updates@asterra.org`). Set up
  `asterra.org` as a sending domain of Email Service. Until then, a subscribe answers `503 mail_unavailable`.
- Turnstile on the newsletter form is optional. To turn it on, make a widget for `dev.asterra.org`, put its site
  key in `TURNSTILE_SITE_KEY` in `apps/website/wrangler.jsonc`, and set the secret `TURNSTILE_SECRET_KEY` as above.
- The copy of the newsletter list in MongoDB is optional. To turn it on, set the secret `MONGODB_URI` as above, with
  the connection string of a database user that has `readWrite` on the database `asterra-website`. Each change
  then also goes to its collection `newsletter_subscribers`. When MongoDB does not answer, the newsletter answers
  `503 unavailable` ([the website README](../apps/website/README.md#the-copy-in-mongodb)).
- To run the same smoke check against the built Worker on your computer:

  ```sh
  pnpm --filter @asterra/dock dev                          # wrangler dev, on http://localhost:8787
  node tools/cli/src/bin.ts smoke http://localhost:8787
  ```

## Releases

A release is the npm package `asterra`: the CLI and a prebuilt bundle of the Worker, the web app, the
migrations and the config template. The CLI version is the Asterra version. A release also deploys
[the production website](#the-production-website).

The workflow can stage a version, and only a person can ship it. A staged version is not on npm.

Only two events start `release.yaml`: a published GitHub Release, and **Run workflow** on `main`.

1. Merge a pull request that changes `version` in each `package.json`, and in the three `Cargo.toml` files and the
   `Cargo.lock` of `apps/client/src-tauri`. The release uses the version of `tools/cli/package.json`. The web app
   shows the version of the root `package.json`. A test fails when the versions are different.
2. Make a GitHub Release (**Releases › Draft a new release**). Give it the new tag `v<version>` on that commit
   of `main`, and write the notes. **Generate release notes** makes a first text from the merged pull
   requests. `asterra upgrade` shows the notes before an upgrade.
3. Publish the release. That makes the tag and starts the run. The run has two stages:
   1. `aikido-gate` and `build` run at the same time. `aikido-gate` runs the release scan of Aikido, and
      fails when the commit has a new finding. `build` runs `pnpm verify`, builds the bundle, and makes the
      package file. It has no secret and no publish rights.
   2. After the two jobs pass, `deploy-website` and `stage-npm` run at the same time. `deploy-website`
      deploys the website to `https://asterra.org`. `stage-npm` installs nothing: it sends the package file
      to the staging queue of npm, with provenance.
4. Read the Drydock report of the staged file. Then approve the staged version on npmjs.com with 2FA. The
   version is on npm only after this step.

No job of the workflow can write to the repository. A person makes the GitHub Release and its tag.

`stage-npm` stages only when the version is not on npm and the tag `v<version>` is on the commit of the run.
Thus each file on npm is from the commit of its tag. Each other run deploys only the website, and the `build`
job shows the reason as a notice:

- The version is on npm. This is also the path of the first version, which a person published by hand.
- The tag `v<version>` does not exist. This is a run of `main` before the GitHub Release.
- The tag is on a different commit. This is a run of `main` after a later merge.

The run of a published release stops when its tag is not `v<version>` of `tools/cli/package.json`, when the
commit of the tag is not on `main`, when `main` has a different version, and for the version `0.0.0`. A
release of the Asterra app (`client-v<version>`) does not start the jobs.

**Run workflow** on `main` deploys the website between two releases. It stages only when `main` is on the
commit of the tag.

If one job of a release run fails, use **Re-run failed jobs** on that run. `deploy-website` deploys the same
commit again. If `stage-npm` fails because the version is in the staging queue already, reject that staged
version on npmjs.com, then run the job again. If the code needs a change, change the version: with immutable
releases, a tag does not move.

Set `min_applied_migration` in `tools/cli/release.json` when the Worker of an earlier release cannot run
on the new migrations. An example is a migration that removes a column that an earlier Worker still uses.
Then an instance must install the release before it first, and `upgrade` refuses to skip that release.

## The production website

The `deploy-website` job of `release.yaml` deploys [`apps/website`](../apps/website/README.md) as the Worker
`asterra-website`, at `https://asterra.org`. It builds with `SITE_URL=https://asterra.org` and
`SITE_INDEXABLE=true`, runs `wrangler deploy --env production`, applies the D1 migrations and runs
`apps/website/scripts/smoke.ts`. It has no rollback yet: a failed smoke check fails the job.

One-time setup:

1. Make the `production` environment. Its deployment rule accepts the branch `main` and the tag
   pattern `v*` ([GitHub setup](#github-setup), step 3). Do this before the first run: a run that names a
   missing environment makes GitHub create it with no rules.
2. Make an API token for the account that has the zone `asterra.org`
   ([Token permissions](#token-permissions)). Add it as the secret `CLOUDFLARE_API_TOKEN`, and add the
   account ID as the secret `CLOUDFLARE_ACCOUNT_ID`.
3. Set the Worker secrets on a trusted computer, as for the development website, with `--env production`.
   For example: `pnpm --filter @asterra/website exec wrangler secret put CRON_SECRET --env production`.
   Until `CRON_SECRET` exists, the newsletter answers `503 not_configured`, and the smoke check fails.
   Use new values, not those of the development website. For `MONGODB_URI`, use a different MongoDB
   deployment: the database name `asterra-website` is the same for each instance.
4. To use Turnstile, make a widget for `asterra.org`, and put its site key in `TURNSTILE_SITE_KEY` of
   `env.production` in `apps/website/wrangler.jsonc`.

The deploy attaches `asterra.org` to the Worker and makes its DNS record and certificate. An A, AAAA or CNAME
record for `asterra.org` stops the deploy: remove such a record before the first run. Keep the MX and TXT
records of the zone. The mail of the newsletter needs them.

A custom domain needs its zone in the account of the Worker. The zone `asterra.org` is in the development
account, so the production website is in that account too. The permissions of a Cloudflare token apply to the
whole account. Thus the development token can change the production Worker, and the production token can
change the development Workers. The two environments keep each token away from the jobs of the other, but
they do not divide the account. To divide it, move the development hosts (`dev.asterra.org` and
`work.asterra.org`) to a zone in a different account.

Only the deploy steps of `deploy-website` get the Cloudflare token. But the job also installs the dependencies
of the website and builds it, as `deploy-website-development.yaml` does, and the deploy steps run the
`wrangler` of that install. So the code of a dependency of the website can reach the token. A build in a job
with no token, and a deploy job that installs only `wrangler`, is not built yet.

The files of the Asterra app come from the R2 bucket `asterra-downloads`. The production website and the
development website read the same bucket, and the two websites build from the same `content/downloads.json`.
So each website can serve each file that it lists. `preview-client.yaml` and `release-client.yaml` write one bucket only:
`DOWNLOADS_BUCKET` in `env` of that file. Each build of the app goes to that bucket.

Each push to `main` deploys the development website. Only a run of the release workflow deploys the
production website. After a merge that changes the website, for example `rollout` in `content/downloads.json`,
open **Actions › release › Run workflow**, and select `main`. That run deploys only the website
([Releases](#releases)).

## The Asterra app

`preview-client.yaml` and `release-client.yaml` build the Asterra app ([`apps/client`](../apps/client/README.md)) for each
platform. The desktop files go to the website: the private R2 bucket behind `/download`
([`apps/website`](../apps/website/README.md#downloads)). The mobile builds of a release go to the test tracks
of the stores: the internal test track of Google Play, and TestFlight. The mobile builds of a preview build
have no signature, and stay workflow artifacts for 14 days. [The Asterra app](app.md) is the guide for the
people who use the app.

The app has two types of build:

- A **preview build** is a build of `main` that is not a release. Its version is the version of
  `apps/client/src-tauri/Cargo.toml`, then the UTC time of the run: `<version>-<YYYYMMDDHHMMSS>`, for example
  `0.2.0-20261216051303`. It goes to the preview channel. It has no tag and no GitHub Release: the
  `Tags only by admins` ruleset lets only an admin make a tag ([Workflow rules](#workflow-rules)).
- A **release** has the version of `Cargo.toml` with no time, the tag `client-v<version>` and a GitHub Release.
  It goes to the stable channel. `release-client.yaml` makes a draft GitHub Release, and an admin publishes it.
  That makes the tag.

### One-time setup

1. Make the update key on a computer that you trust: `pnpm --filter @asterra/client tauri signer generate -w asterra-updater.key`.
   Keep the private key and its password offline, in two places. A lost key means that no installed app can
   update again. A leaked key lets a person who can change the website offer a file that the app installs.
2. In the `client-release` environment (main only), add:
   - The secrets `TAURI_SIGNING_PRIVATE_KEY` (the text of the private key) and
     `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`. Only the step that signs the update files gets them. The build step
     does not.
   - For macOS signing, `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`,
     `APPLE_ID`, `APPLE_PASSWORD` and `APPLE_TEAM_ID`. Without them the macOS file is an unsigned preview. Only
     the step that makes the bundles (`tauri bundle`) gets them. The step that compiles the app runs the code
     of the dependencies, and gets no signing secret. The signing of Windows builds is not done yet.
   - For the mobile test builds of a release, the secrets of [Mobile test builds](#mobile-test-builds). Without
     them the Android bundle is not signed, the iOS job builds for the simulator, and no job uploads to a store.
3. Make the environment `client-downloads`, with the deployment rule **main only**. Add the secrets
   `CLOUDFLARE_API_TOKEN` (Workers R2 Storage: Edit, see [Token permissions](#token-permissions)) and
   `CLOUDFLARE_ACCOUNT_ID`.

The update host, the public key and the bucket are not secrets. `env` of `preview-client.yaml` and of
`release-client.yaml` holds them, with the same values:

- `UPDATE_URL` is `https://asterra.org`, the origin of the website. Each app keeps the host of its build, so do
  not change it after the first public file.
- `UPDATER_PUBLIC_KEY` is the text of the `.pub` file of step 1.
- `DOWNLOADS_BUCKET` is `asterra-downloads`, the one bucket of the two websites. The website deploy makes the
  bucket.

Without the update key, the build has no updater, and the job says so. Set the secret of the private key and
`UPDATER_PUBLIC_KEY`, or none of them: the job stops when only one exists.

### Mobile test builds

Only a release sends a mobile build to a store. The jobs `android` and `ios` of `release-client.yaml` build the
app. The jobs `android-store` and `ios-store` send a signed build to a test track. They do this only when their
secrets exist in the `client-release` environment, and only after the `publish` job passed. The application id
of both stores is `identifier` of `apps/client/src-tauri/tauri.conf.json`. A store does not let you change that
id later.

The mobile jobs of `preview-client.yaml` sign nothing and upload nothing. A store accepts each version one time,
and the mobile build of a preview build has the version of `Cargo.toml`, which is the version of the release.

**Android**

1. Make the upload keystore on a computer that you trust:
   `keytool -genkey -v -keystore upload-keystore.jks -keyalg RSA -keysize 2048 -validity 10000 -alias upload`.
   Keep the file and its password offline, in two places. The job signs with an RSA key or an EC key.
2. Add the secrets `ANDROID_KEYSTORE` (the file as base64 text: `base64 -w 0 upload-keystore.jks` on Linux,
   `base64 -i upload-keystore.jks` on macOS), `ANDROID_KEYSTORE_PASSWORD` and `ANDROID_KEY_ALIAS`. Add `ANDROID_KEY_PASSWORD` only when the key has a
   password of its own.
3. In the Play Console, make the app with the application id. Upload the first bundle by hand: Google Play
   reads the signature and the application id from it. Use the signed bundle of the workflow artifact
   `asterra-app-android-signed-<commit>` of a release run. The artifact `asterra-app-android-<commit>` has no
   signature. That upload uses the version code of the release, so the next upload needs a higher version.
4. In the Google Cloud project of the Play Console, make a service account and a JSON key for it. In the Play
   Console, invite the service account, and give it only the permission to release the app to test tracks.
5. Add the JSON text of the key as the secret `GOOGLE_PLAY_SERVICE_ACCOUNT`.

- The job `android` builds the bundle with no secret and no environment. The job `android-store` gets the
  bundle as an artifact. It runs no build and installs no package. Only its sign step gets the keystore, and only
  its upload step gets the service account. The desktop jobs have the same rule: the step that compiles gets no
  signing secret.
- The upload step runs `tools/release/play-upload.ts` with Node and no package. It makes one edit: the bundle,
  the release of the track, and the commit. A step that fails changes nothing on the track.
- `env` of the workflow file has `PLAY_TRACK` (`internal`) and `PLAY_STATUS` (`completed`). Google Play accepts
  only a `draft` release for an app that had no review yet. Set `PLAY_STATUS` to `draft` until then, and make the
  release from the draft in the Play Console. The tool refuses the track `production`.

**iOS**

1. In App Store Connect, make the app with the bundle id.
2. In the Apple Developer account, make an **Apple Distribution** certificate, and an **App Store Connect**
   provisioning profile for the bundle id. Export the certificate from Keychain Access as a `.p12` file with a
   password.
3. Add the secrets `IOS_CERTIFICATE` (`base64 -i <file>.p12`), `IOS_CERTIFICATE_PASSWORD` and
   `IOS_MOBILE_PROVISION` (`base64 -i <file>.mobileprovision`). The job also needs `APPLE_TEAM_ID`.
4. In **Users and Access › Integrations** of App Store Connect, make an API key with the Developer access.
   `altool` uses the key for the upload.
5. Add the secrets `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` and `APPLE_API_PRIVATE_KEY` (the text of the `.p8`
   file).

- With the team and the three `IOS_` secrets, the job `ios` builds for a device with the export method
  `app-store-connect`. Xcode signs in the build, and `tauri ios build` has no separate bundle command. So the
  step that compiles the app also gets the certificate, and a build script of a dependency runs in that step.
  The desktop jobs do not have this limit. If you do not accept it, do not add the three `IOS_` secrets.
- The build step does not get the API key. Only the job `ios-store` gets it. That job runs no build and no
  code of the repository. It writes the key file on the runner, uploads the `.ipa` file to TestFlight with
  `altool`, and removes the key file.
- With only some of the three `IOS_` secrets, or only some of the three API key secrets, the job stops with an
  error. Without the API key, the signed `.ipa` file stays a workflow artifact.
- The certificate and the profile have an end date. Replace the secrets before that date.
- TestFlight can ask for the export compliance answer of each build. The key `ITSAppUsesNonExemptEncryption` in
  `apps/client/src-tauri/Info.ios.plist` gives the answer one time. The file does not have the key: the answer
  is a legal statement of the owner of the store account.

**Limits**

- A store accepts each version one time. The Android version code is `major × 1000000 + minor × 1000 + patch`,
  and the iOS build number is the version. To upload again, raise the version.
- A store upload cannot be undone. So the store jobs need the `publish` job: a store gets a version only after
  its desktop files are in the bucket. The bucket refuses the files of a different run of that version, so one
  run only can pass `publish`. Without the secrets of `client-downloads`, the `publish` job stops, and no store
  job runs.
- The mobile jobs need the `aikido-gate` job, as the desktop jobs do.
- When a store job fails, use **Re-run failed jobs** of the same run. A new run cannot upload that version. If
  the fix needs a new commit, raise the version.
- No session and no pull request ran these jobs with real secrets. Examine the first run with each store.

### Make a preview build

1. Open **Actions › preview-client › Run workflow**, and select `main`. The workflow stops on a different ref.
   It also stops when the version of `Cargo.toml` is a prerelease or `0.0.0`, and when the tag
   `client-v<version>` exists: a preview build is lower than the release of its version, so after the release
   it needs a higher version. Only the answer "not found" for the tag lets the run continue.
2. The desktop jobs build with the version of the preview build. `Cargo.toml` keeps its version: the job gives
   the version to Tauri as a config file.
3. The publish job uploads the files to R2, and writes the entry for `apps/website/content/downloads.json` in
   the summary of the run. The entry has the size, the SHA-256 and the MD5 of each file. The file route of the
   website compares the size and the MD5 with the R2 object. The `notes` of the entry are the commits of the
   build: `https://github.com/jaredwray/asterra/commits/<commit>`.
4. Add the entry at the top of `releases`, set `rollout` (0 to 100), and open a PR. The site offers the files
   and the updater offers the version after the merge and the website deploy. For the production website, the
   deploy is a run of the release workflow ([The production website](#the-production-website)). Raise
   `rollout` in later PRs.

The app offers a preview build only to a person who set the update channel to **Preview** in the settings of
the app. The download page does not show a preview build. It shows only the newest release.

To raise the version of the source, change it in `apps/client/src-tauri/Cargo.toml` and
`apps/client/package.json` in a PR. The test `apps/client/shell/test/version.test.tsx` checks that they agree.

The upload never writes on an object. Before the first upload, the job reads each key
`client/<version>/<name>`:

- A key that does not exist gets the file.
- A key with the same bytes stays. Thus, when the publish job fails, use **Re-run failed jobs**: the job uses
  the files of the same run again.
- A key with different bytes stops the job. Start a new run: it gets a new version.
- Any other error of the read stops the job.

Nothing deletes a file from the bucket. A build with no entry in `downloads.json` stays in the bucket, and the
website does not serve it.

### Make a release

A release is for all persons: it goes to the stable channel. Make a preview build of the same commit first, and
use it.

1. Open **Actions › release-client › Run workflow**, and select `main`. The workflow stops on a different ref.
   It also stops when the version of `Cargo.toml` is a prerelease or `0.0.0`, and when the tag
   `client-v<version>` exists.
   - The `aikido-gate` job runs the release scan of Aikido, as in [Releases](#releases). It uses the secret
     `AIKIDO_CLIENT_API_KEY` of the `release` environment. The desktop jobs and the publish job start only
     after the gate passes. A preview build has no gate.
2. The desktop jobs build the version of `Cargo.toml`. The publish job uploads the files to R2, with the same
   rules as for a preview build, and writes the entry for `downloads.json` in the summary of the run. The
   `notes` of the entry are the GitHub Release: `https://github.com/jaredwray/asterra/releases/tag/client-v<version>`.
   - The mobile jobs build the Android bundle and the iOS app. After the publish job, the store jobs send them
     to the test tracks, when their secrets exist ([Mobile test builds](#mobile-test-builds)).
3. The draft job makes the draft GitHub Release **Asterra app \<version\>** with the files, `SHA256SUMS`,
   `THIRD-PARTY-NOTICES.txt` and `release.json`. The summary of the job has its link. A draft has no tag.
4. Open the draft as a repository admin. Write the release notes. Clear **Set as the latest release**: the
   latest release is the release of Asterra. Then publish. That makes the tag `client-v<version>` on the commit
   of the run. A published release does not change.
5. Add the entry at the top of `releases`, set `rollout`, and open a PR. Merge it after step 4: before that, the
   link of the notes has no page. The remaining steps are the same as for a preview build.

The jobs have separate permissions. The publish job has the Cloudflare token and cannot write to the
repository. The draft job can write to the repository, and gets no secret.

- When a job fails, use **Re-run failed jobs**. The publish job skips each object with the same bytes. The
  draft job puts the files in the draft again.
- A new run builds new bytes, and the bucket refuses them. Thus, when you do not publish a draft, delete the
  draft, and raise the version before the next run.
- After the release, a preview build needs a higher version in `Cargo.toml`.

### Stop a release

- Before the app offers it to all: lower `rollout` to 0 in a PR. The download page still lists the release.
- To withdraw it: add `"rollback": "<reason>"` to its entry in a PR. The site then neither lists nor serves
  its files, and the updater offers the release before it. An app that has the withdrawn version keeps it: the
  updater never offers a lower version. Release a fixed, higher version.

### Check a download

Compare the SHA-256 of the file with the download page or `SHA256SUMS`. A release also has the value in its
GitHub Release.
`shasum -a 256 <file>` on macOS and Linux, `Get-FileHash <file>` in PowerShell.

### Rotate the update key

An installed app trusts only the public key of its build. To change the key, release a version that has the
new public key and is signed with the old key. After most apps have that version, sign with the new key. An
app that skips that version cannot update, and must install from the download page again.

## Encryption of stored secrets

The Worker stores some secrets that it must read back to do its work. It encrypts each of these secrets with
the Worker secret `ENCRYPTION_KEY` before it writes it to D1. The Worker stores no secret as plaintext.

| Secret | D1 column |
| --- | --- |
| The VAPID private key of [Web Push](#web-push) | `chat_push_settings.private_key` |
| The API token of [AI](#ai) from Admin › AI | `ai_settings.api_token` |
| The App Secret and the TURN key token of [Meet](#meet) from Admin › Meet | `meet_settings.app_secret`, `turn_key_token` |
| The signing secret, the auth key and the custom header value of each webhook endpoint | `webhook_endpoints.secret`, `previous_secret`, `auth_key`, `header_value` |
| The signing secret of each MCP Events subscription | `webhook_endpoints.secret`, `previous_secret` |
| The signing secret of each incoming webhook of Chat | `chat_incoming_webhooks.signing_secret` |
| The TOTP secret of each person with two-step verification | `principals.totp_secret`, `totp_pending_secret` |

`ENCRYPTION_KEY` is necessary before somebody saves one of these secrets. Without it, each save of a secret
fails with an error that names `ENCRYPTION_KEY`, and the Worker stores nothing. This applies to a token in
Admin, a new webhook, a subscription of MCP Events, and a setup of two-step verification. A change that
contains no secret needs no key. The other functions of Asterra work without the key.

`npx asterra install` makes the key and sets it for you. To set it yourself:

1. Make a random value of 32 characters or more, for example with `openssl rand -base64 48`.
2. Keep a copy of the value in a safe place, such as a password manager. Do not keep it with a backup of D1.
   Cloudflare does not show a secret again, and a lost key loses the encrypted values.
3. Set the value as a Worker secret: `wrangler secret put ENCRYPTION_KEY --name <worker>`. Use a different
   value for each instance.

- The cipher is AES-256-GCM. The Worker derives the AES key from `ENCRYPTION_KEY` with HKDF-SHA-256. Each
  stored value has its own random IV. It opens only in its own column and its own row, so a value that you
  copy to a different row does not open.
- `ENCRYPTION_KEY` must have 32 characters or more. A shorter value is the same as no value.
- The Worker never uses a stored value as plaintext. A value that does not open is the same as no secret.
- An API answer or an MCP answer never has a stored secret.
- The Worker does not encrypt hashes (passwords, API tokens, sessions, OAuth tokens, invite links), mail, files
  or messages. It does not encrypt the keys of a push subscription of a device.
- The old tables `webhooks` and `chat_webhooks` from before migration `0013` can hold a plaintext copy of a
  signing secret. The Worker does not write these tables, and it sends no POST with such a secret.
- You cannot change the key and keep the stored secrets. Do not change the value after you set it.

If you lose or change `ENCRYPTION_KEY`, the Worker cannot read the stored secrets. Each read writes the error
line `sealed secret cannot open` with the name of the column and the id of the row. The line never has the
secret. The same occurs if you delete the Worker secret. Set the correct value again, or repair each secret:

| Secret | Without the correct `ENCRYPTION_KEY` | The repair |
| --- | --- | --- |
| VAPID private key | Web Push is off | Select **Replace keys** in Admin › Chat. Each browser subscribes again |
| API token of AI | AI uses `AI_GATEWAY_TOKEN`. Without that secret, AI makes no calls | Enter the token again in Admin › AI |
| App Secret and TURN key token of Meet | Meet uses the `REALTIME_*` Worker secrets of that pair. Without them, Meet has no SFU app (or no TURN key) | Enter the secret again in Admin › Meet |
| Webhook endpoint | No POST goes out. The endpoint shows the error `secret_unreadable`, and it stops after 5 failed events | Delete the endpoint and create it again. Give the new signing secret to the receiver |
| MCP Events subscription | No POST goes out, as for a webhook endpoint | The client subscribes again |
| Incoming webhook of Chat | Each POST gets HTTP 401 | Delete the webhook and create it again. Give the new signing secret to the sender |
| TOTP secret | The person cannot sign in with a code. A passkey still signs in. A password without a second step never signs in | Turn off two-step verification for the person (see [Recover a sign-in](#recover-a-sign-in)). The person sets it up again |

API tokens and sessions from before still work, so an owner or an admin can make these repairs.

## Backups

The `asterra` CLI backs up an instance into a folder: a backup repository. Run it from cron or from a GitHub
Actions schedule, then copy the folder to the storage that you select. A backup holds the mail, the drives with
their docs and sheets, the calendars, Chat, the directory and the files in R2. The [archive
README](../apps/dock/src/archive/README.md) tells what a backup holds, and the [CLI
README](../tools/cli/README.md#backups) tells the format and the encryption.

There are three restores:

- `asterra restore --user` puts back the mail, the drive and the calendar of one person or agent in a live
  instance ([Restore a person or an agent](#restore-a-person-or-an-agent)).
- `asterra restore --team-mailbox`, `--shared-drive` and `--room` put back one team mailbox, one shared drive or one
  Chat room in a live instance ([Restore a team mailbox, a shared drive or a room](#restore-a-team-mailbox-a-shared-drive-or-a-room)).
- `asterra restore --instance` puts back the whole instance into a new install, after the loss of the Cloudflare
  account or of its data ([Rebuild a lost instance](#rebuild-a-lost-instance)).

`asterra undelete` brings back a person or an agent that somebody deleted
([Bring back a deleted person or agent](#bring-back-a-deleted-person-or-agent)).

> [!IMPORTANT]
> No command restores a deleted shared drive or a deleted room in a live instance, or the directory. Only a rebuild
> of the whole instance puts them back.

Cloudflare also keeps up to 30 days of history of D1 and of the Durable Objects. That history is in the same account,
so it does not replace a backup. For a recent mistake in the directory, see
[Cloudflare data protection](#cloudflare-data-protection).

### Make a token for backups

1. Sign in at the host as the owner. Only the owner can make a backup or a restore, and only with an API token:
   the backup operations refuse a browser session.
2. In **Settings › API tokens**, create a token with only the scope `backups.read`. Use it for the scheduled
   backups.
3. Keep the token in a file that only the backup user can read, for example `/etc/asterra/backup.env`
   (mode 0600):

   ```sh
   ASTERRA_URL=https://work.example.com
   ASTERRA_TOKEN=<the token>
   ASTERRA_BACKUP_PASSPHRASE=<a long random passphrase>
   ```

4. Before a restore, create a second token with `backups.read` and `backups.restore`. Delete it after the restore.

An admin cannot give these scopes, and an agent cannot have them. If you give the backup token an expiry date,
the backups fail with 401 after that date. Put a reminder in your calendar to make a new token before it expires.

### Schedule a backup

With cron on a server (each night at 03:15, keep 30 instance snapshots):

```sh
15 3 * * * set -a && . /etc/asterra/backup.env && npx asterra@<version> backup --repo /var/backups/asterra --keep 30
```

Then copy `/var/backups/asterra` to a second place, for example with `rclone sync` or `aws s3 sync`.

With a GitHub Actions schedule, keep the repository in a bucket and sync it before and after the backup:

```yaml
on:
  schedule:
    - cron: "15 3 * * *"
# Two runs at the same time would each sync their own copy, and the last sync would delete the other snapshot.
concurrency:
  group: asterra-backup
  cancel-in-progress: false
jobs:
  backup:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-node@v4
        with:
          node-version: 24
      - run: aws s3 sync s3://my-asterra-backups ./repo
      # Stop if the download brought no repository, so the last sync cannot delete the backups in the bucket.
      - run: test -f ./repo/asterra-backup.json
      - run: npx asterra@<version> backup --repo ./repo --keep 30
        env:
          ASTERRA_URL: https://work.example.com
          ASTERRA_TOKEN: ${{ secrets.ASTERRA_BACKUP_TOKEN }}
          ASTERRA_BACKUP_PASSPHRASE: ${{ secrets.ASTERRA_BACKUP_PASSPHRASE }}
      - run: aws s3 sync ./repo s3://my-asterra-backups --delete
```

The job also needs the credentials of the bucket. Make the repository with a first backup on your computer, and
upload it with `aws s3 sync`, before the first scheduled run. Each run downloads the whole repository, so a large
repository is faster on a server with its own disk.

- A backup exits with 0 when it writes a snapshot, and with 1 when it fails. A failed backup leaves no snapshot.
  Let cron or GitHub tell you about a failure.
- The lock file of the repository stops a second run at the same time. A run touches the lock each 10 minutes,
  so a later run takes over the lock of a run that stopped after 6 hours.
- Each object of a snapshot comes from one time. If an object changes during three tries of its export, the
  backup writes it with `consistent: false` and warns. A restore of that object also warns. The D1 directory
  comes from one snapshot, which the instance copies at the start of its export. A D1 database that is larger
  than 512 MiB gets no snapshot, and neither does a directory whose copy fails. The backup then reads it live,
  writes it with `consistent: false` and warns. A rebuild drops each row of the directory that points to a row
  that is not in the snapshot.
- Run `asterra backup verify --repo <dir>` from time to time. It reads each file of the newest snapshot.
- `asterra backup list --repo <dir>` shows the snapshots.

### Encrypt the backups

Set `ASTERRA_BACKUP_PASSPHRASE` (or give `--passphrase-file`) before the first backup. The CLI then encrypts each
file of the new repository. Without a passphrase, the repository is plain, and the first backup writes a warning.

- Keep the passphrase apart from the repository, for example in a password manager. A lost passphrase cannot be
  recovered, and the backups do not open without it.
- You cannot add, remove or change the passphrase of a repository. Start a new repository.

### Keep these values apart from the backups

| Value | Why |
| --- | --- |
| The passphrase of the repository | The encrypted repository does not open without it |
| `ENCRYPTION_KEY` of the instance | The backup holds the [sealed secrets](#encryption-of-stored-secrets). They open only with this key |
| The backup token | It reads all the data of the instance. Delete it and make a new token if somebody gets it |
| The Cloudflare login of a second account | A rebuild needs an account. The account of the instance can be the loss |

### Restore a person or an agent

A restore replaces the mail, the drive (with its docs and sheets) and the calendar of one person or agent with the
data of a snapshot. Each change after the snapshot is lost.

1. Make a token with `backups.read` and `backups.restore` (see above), and put it in `ASTERRA_TOKEN`.
2. Find the snapshot with `asterra backup list --repo <dir>`. Without `--snapshot`, the restore uses the newest
   instance snapshot.
3. Run the restore:

   ```sh
   npx asterra@<version> restore --repo /var/backups/asterra --user person@example.com --snapshot 20261204T031500Z
   ```

4. Read what the CLI tells you, and confirm. Without a terminal, give `--yes`.
5. Delete the restore token.

To restore only a part, give `--only` with `mail`, `drive` or `calendar`, with commas between them. For example,
`--only mail` puts back only the mail, and keeps the drive and the calendar as they are. `drive` also restores the
docs and sheets of the drive.

Before it changes anything, the CLI writes a safety snapshot of the person into the same repository. To undo the
restore, restore that safety snapshot with `--snapshot`. `--no-safety-backup` skips it.

- Shares and calendar access go back to the state of the snapshot. A share that somebody removed after the
  snapshot comes back. Check the shares of the person after the restore.
- A mail in the queue of the snapshot does not go out again: it shows as not sent. A mail that waited in the
  queue at the time of the restore does not go out either.
- No agent draft waits after a restore. Each draft that waited is canceled, and its agent must send it again. A
  draft that got a decision after the snapshot keeps that decision.
- A file that somebody moved into the drive after the snapshot is lost from the drive. The safety snapshot has
  it.
- A very large mailbox can be too large for one restore. The [archive
  README](../apps/dock/src/archive/README.md#limits-of-one-object) gives the limits.
- The account of the person stays as it is: the password, the tokens, the sessions and the role.
- A restore refuses a deleted person or agent. Bring them back first
  ([Bring back a deleted person or agent](#bring-back-a-deleted-person-or-agent)). If the erase layer erased
  their data, only a [rebuild](#rebuild-a-lost-instance) brings it back, and the CLI tells you so.
- The Chat messages of the person stay as they are. To restore a room, see
  [Restore a team mailbox, a shared drive or a room](#restore-a-team-mailbox-a-shared-drive-or-a-room).
- Use the CLI of the release that runs on the instance, or a newer CLI. A restore refuses a snapshot from a
  newer release. A snapshot from an older release gets the migrations of the instance.

### Restore a team mailbox, a shared drive or a room

A restore replaces one team mailbox, one shared drive (with its docs and sheets) or one Chat room with the data of a
snapshot. Each change after the snapshot is lost. Give the object by its id, or:

- a team mailbox by its address: `--team-mailbox ops@example.com`. An alias does not find it;
- a shared drive by its name: `--shared-drive Finance`;
- a room by its name: `--room General`. A direct message has no name, so give its id.

If two objects of the snapshot have the name, the CLI shows their ids. Then give the id.

```sh
npx asterra@<version> restore --repo /var/backups/asterra --room General --snapshot 20261204T031500Z
```

Do the steps of [Restore a person or an agent](#restore-a-person-or-an-agent) with this command. Before it changes
anything, the CLI writes a safety snapshot of the object, and shows the command that undoes the restore. That
command gives the id of the object: a safety snapshot has no directory, so it finds the object only by its id.

- A team mailbox keeps its members and its access of now. Its mail goes back to the snapshot.
- A shared drive and a room get the members of the snapshot, with their roles. A person or agent that got access
  after the snapshot loses it. A member that left after the snapshot comes back.
- A member that is deleted now gets no access. A room removes that member again, as the delete did.
- A room ends its call now. The messages and the settings of the room go back to the snapshot, and its search
  results follow.
- A file that somebody moved into the shared drive after the snapshot is lost from it. The safety snapshot has it.
- A deleted shared drive or room cannot come back in a live instance. The CLI stops before it changes anything.
  Only a [rebuild](#rebuild-a-lost-instance) brings it back.
- `--only` goes only with `--user`.

### Bring back a deleted person or agent

A delete does not erase the mail, the drive and the calendar of a person or an agent. Nobody can open them, but they
stay. `asterra undelete` puts the person or agent back in the directory, so their data comes back as it was at the
delete. The CLI takes their addresses from the directory of a snapshot from before the delete.

1. Make a token with `backups.read` and `backups.restore` (see above), and put it in `ASTERRA_TOKEN`.
2. Run the undelete:

   ```sh
   npx asterra@<version> undelete --repo /var/backups/asterra --user person@example.com
   ```

   Without `--snapshot`, the CLI finds the person in the newest instance snapshot that has the address. A snapshot
   from after the delete has the person without an address, so the CLI skips it. If a new account has the address
   now, the CLI looks in older snapshots for the deleted owner of the address. The CLI then takes the addresses from
   the newest snapshot in which the person has addresses: their addresses at the delete.

   If a person or agent that is not deleted has one of these addresses now, the CLI stops before any change, and
   names them. For a team mailbox with the address, the instance refuses the undelete, and nothing changes. Free
   the address first: remove the alias, or give the account a different primary address. Or give different
   addresses with `--address` and `--aliases`.

   To give different addresses, use these options. The CLI still finds the person with `--user`.

   - `--address <address>`: the primary address in place of the primary of the snapshot. An alias of the
     snapshot can become the primary.
   - `--aliases <list>`: the aliases in place of the aliases of the snapshot, with commas between them.
     `--aliases ""` gives no aliases.

   The CLI shows the addresses that it sends, and the addresses of the snapshot that do not come back. Each
   address must use a saved mail domain and be free.

   - With `--address`, the old primary does not come back. To keep it as an alias, give it in `--aliases`.
   - If a mail domain of the person was removed, give both options: `--address` for the primary and `--aliases`
     for the aliases that remain on saved domains.
3. Read what the CLI tells you, and confirm. Without a terminal, give `--yes`.
4. Sign in as the owner. In **Admin › Members**, restore the person or agent: they come back archived, so they
   cannot sign in before this step.
5. Give a person a sign-in: an invite link or a new password. Give an agent or a service account a new API token.
   An agent can also connect through OAuth again. A service account cannot use OAuth.
   The backup token cannot do steps 4 and 5: they need a session or a token with each human scope.
6. Add them again to their team mailboxes and mailbox delegations.
7. Delete the undelete token.

These do not come back, because the delete removed them:

- the password, the passkeys and the two-step verification;
- the API tokens, the OAuth connections and the sessions;
- the team mailbox memberships and the mailbox delegations (given and received);
- the webhooks;
- the Chat rooms that the delete left (at most 50), and each room that an admin removed them from after the delete.
  A room cleanup that runs during the undelete can still remove them from the rooms that it started (at most 25);
- the scheduled and queued mail of their mailbox that was due while they were deleted: each of these sends failed;
- the share requests and member requests of a deleted agent that waited for an answer.

These come back by themselves, because the delete left them:

- the role (an admin comes back as an admin) and the scopes of an agent;
- the mail approval rule of an agent or a service account, with its approved recipients and its copies;
- the shared drives and the items that others shared with them;
- the Chat rooms that the delete did not leave.

After the undelete, their mail, drive and calendar are as they were at the delete. To roll them back to the
snapshot, run `asterra restore --user` with the same `--snapshot` after the undelete
([Restore a person or an agent](#restore-a-person-or-an-agent)). This is not necessary to get the data back.

- The delete turned off the auto labels and the sign-in codes of the mailbox. The person turns them on again in
  Mail settings.
- An address that a different person, agent or team mailbox has now cannot come back. Free it first, or the
  undelete changes nothing.
- The audit log has the undelete with the addresses that came back.
- An agent comes back only after its sponsor. Bring back the sponsor first.
- A person or agent whose data was erased cannot come back with an undelete. Only a
  [rebuild](#rebuild-a-lost-instance) from a backup brings their data back.

### Rebuild a lost instance

A rebuild puts a whole instance back from an instance snapshot: the directory, the accounts, the mail, the drives,
the calendars, Chat and the files. Use it when the instance is lost, for example after the loss of the Cloudflare
account. Do the rebuild into a new install where setup did not run.

1. Install the release that made the snapshot, on the account that you select. Use the host of the old instance,
   so the links and the addresses stay the same (give `--replace-dns` if the old DNS records are there). Use
   [Install without questions](#install-without-questions) without `--owner-name` and `--owner-address`, so
   setup does not run:

   ```sh
   npx asterra@<version> install --yes --name rivus --hostname work.rivus.com --secrets-out ./rivus-secrets.env
   ```

   The file holds `SETUP_TOKEN` and a new `ENCRYPTION_KEY`. Do not open the host in a browser, and do not
   create an owner.
2. Set the `ENCRYPTION_KEY` of the old instance, so the sealed secrets of the snapshot open:

   ```sh
   npx wrangler secret put ENCRYPTION_KEY --name asterra-rivus
   ```

3. Put the setup token in `ASTERRA_SETUP_TOKEN`, without an echo, and run the rebuild:

   ```sh
   read -rs ASTERRA_SETUP_TOKEN && export ASTERRA_SETUP_TOKEN
   ```

   ```sh
   npx asterra@<version> restore --instance --repo /var/backups/asterra --url https://work.rivus.com
   ```

   Without `--snapshot`, the rebuild uses the newest instance snapshot. Read what the CLI tells you, and
   confirm. Without a terminal, give `--yes`.
4. Delete the setup token: `npx asterra secrets clear-setup-token --name rivus`. Delete the file of step 1.
5. Point the MX records and the other mail DNS records of each mail domain to the new instance (see
   [Mail](#mail)).

The CLI checks each file of the snapshot before it changes anything. The instance is live only after the last
step of the rebuild: until then, nobody can sign in, and the restored objects do no work. If the rebuild stops,
run the same command again. It skips each object that the instance has from the same snapshot, and uploads only
the files that the instance does not have.

The rebuild refuses these instances:

- An instance with an account. Setup ran, or a different rebuild made it live.
- An instance with different D1 migrations. Install the release of the snapshot, rebuild, then
  [upgrade](#upgrade).
- An instance with a different `ENCRYPTION_KEY`, unless you give `--lost-encryption-key`.

After a rebuild:

- Each person signs in again with their password. The sessions of the old instance do not work. A passkey works only
  when the new instance has the same host.
- The API tokens and the OAuth grants of the snapshot work. Each token with `backups.restore` is revoked. A
  backup token with only `backups.read` works, so the scheduled backups continue when you point `ASTERRA_URL` to
  the new instance.
- A scheduled message of Chat that was due at the time of the snapshot shows as not sent.
- A mail in the queue of the snapshot shows as not sent.
- Each change after the snapshot is lost.
- The restored mailboxes, calendars and rooms start their work up to 15 minutes after the rebuild: the mail
  in their queues, the reminders and the index of the search of Chat. Until then, a search of Chat can find fewer
  messages.

If the old `ENCRYPTION_KEY` is lost, give `--lost-encryption-key`. The CLI then warns, and the rebuild turns
off two-step verification for each person. No other sealed secret opens. Repair each one as the table in
[Encryption of stored secrets](#encryption-of-stored-secrets) tells. Each person can set up two-step verification
again.

## Cloudflare data protection

Cloudflare keeps a short history of some of the data of an instance. This history helps after a recent mistake.
It does not replace the [backups](#backups). It is in the same account as the instance, and it keeps at most 30
days. It has no history of the files in R2. The facts below come from the Cloudflare docs of December 2026. Read the
linked pages for changes.

| Data of the instance | Cloudflare feature | What it gives |
| --- | --- | --- |
| The D1 directory | [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) | A restore of the whole database to a minute in the last 30 days. It is always on, at no cost |
| The Durable Objects (mail, drives, docs, calendars, Chat) | [Point-in-time recovery](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/) | 30 days of history for each object. Only code of the Worker can start a restore, and Asterra has no command for it |
| The files in R2 | [Bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/) | No history: R2 has no versions and no soft delete. A lock refuses each delete and overwrite for a time |
| The code of the Worker | [Rollbacks](https://developers.cloudflare.com/workers/configuration/versions-and-deployments/rollbacks/) | The code and the settings of an earlier version. A rollback changes no data. Use [`asterra rollback`](#upgrade) |
| The queues | [Message retention](https://developers.cloudflare.com/queues/platform/limits/) | The jobs that wait, also in a dead letter queue, for the retention period of the queue (at most 14 days) |

The [Workers Paid plan](#prerequisites) gives the 30 days. The Workers Free plan gives 7 days of D1 history.

None of these features protects against these losses. Only a backup outside the account brings the data back:

- the loss of the Cloudflare account, or of its login;
- the delete of the D1 database, the R2 bucket or the Worker. The Cloudflare docs give no way to bring them back;
- a change that is older than 30 days;
- the delete or overwrite of a file in R2.

Data that somebody deletes in Asterra stays in the Cloudflare history of D1 and of the Durable Objects for up to
30 days. A file that Asterra deletes from R2 is gone at once.

### Protect the Cloudflare account

- Turn on two-factor authentication for each member of the Cloudflare account.
- Give the Super Administrator role to two people, so the loss of one login does not lock you out.
- Give each API token only the permissions and the resources that it needs. See [Token permissions](#token-permissions).
- Use one account for each instance. See [Several instances in one account](#several-instances-in-one-account).
- Copy the backups to a different account or to a different provider. See [Schedule a backup](#schedule-a-backup).

### Undo a recent change of the directory

The D1 directory holds the people and agents, their passwords, passkeys, roles and addresses, the sessions, the API tokens
and the OAuth grants. It also holds the settings, the webhooks, the mailbox delegates, the members of team
mailboxes, and the index of the shared drives and rooms. No `asterra` command restores the directory in a live
instance. D1 Time Travel can put it back to a time in the last 30 days.

> [!WARNING]
> Time Travel overwrites the whole directory in place. It does not change the Durable Objects or R2, so the
> directory and the objects then disagree. It can also undo security changes. Use it only as a last step, for a
> mistake that you cannot correct in **Admin**. Use it only a short time after the mistake.

A restore to time T undoes each change of the directory after T:

- A password or a two-step setup that somebody changed after T goes back to the earlier one.
- A passkey that somebody removed after T signs in again, with no password and no code. A passkey that somebody added
  after T stops.
- A session, an API token or an OAuth grant that somebody revoked after T works again.
- A role, an archive, the scopes of an agent or a mail approval rule goes back to its value at T.
- A mailbox delegate, a member of a team mailbox, a webhook or a Chat incoming webhook that somebody removed after
  T comes back.
- A person or agent that somebody deleted after T comes back, with their password, tokens, sessions and addresses.
  They can sign in at once.
- A session or an API token that somebody made after T stops. Each person that signed in after T must sign in
  again, and a backup token made after T gets 401.
- A person, agent, address, team mailbox or shared drive that somebody made after T is gone from the directory.
  Their objects stay, but nobody can open them, and the next `asterra backup` does not copy them.
- A shared drive or a room that somebody deleted after T shows again in the lists, but its object refuses each
  call.
- The index of the members of a shared drive or a room can disagree with the object. The object decides each
  access. A wrong row stays until that member changes.
- An agent draft that waits for an approval can be missing from the list, or a decided draft can show as open.

Do not restore to a time before a rebuild or a [Start fresh](#start-fresh-from-setup). Do not restore to a time
before the last D1 migration. The restore also removes the migration, and the running Worker needs it. This
command shows the time of the last migration:

```sh
npx wrangler d1 execute asterra-<name>-directory --remote --command "SELECT name, applied_at FROM d1_migrations ORDER BY id DESC LIMIT 1"
```

An instance from before the CLI has the database `soldock-directory` (see [Upgrade](#upgrade)).

1. Make an `asterra backup` of the instance. Keep this snapshot: it is the only copy of the objects that the
   restore cuts off from the directory.
2. Find the bookmark of the time. Give the time in UTC:

   ```sh
   npx wrangler d1 time-travel info asterra-<name>-directory --timestamp="2026-12-04T09:30:00+00:00"
   ```

3. Restore the directory to the bookmark:

   ```sh
   npx wrangler d1 time-travel restore asterra-<name>-directory --bookmark=<bookmark>
   ```

   Wrangler asks before it changes anything. The restore cancels the queries that run at that time.
4. Keep the bookmark that the restore shows. To undo the restore, restore that bookmark. This is the only way back
   for the people, agents and drives that the restore removed.
5. Sign in again. In **Admin**, check the people, the agents, their roles and their tokens.
6. Revoke each session and token that came back. Delete again each person, agent, delegate and webhook that came
   back. Tell each person whose password came back to change it.

If you restored to a time before a migration, run `npx asterra upgrade` at once. It applies the missing migrations
again.

D1 permits at most 10 restores of a database in 10 minutes.

### Lock the bucket of the backups

A bucket lock refuses each delete and overwrite of a file for a time. On the bucket of the
[backup repository](#schedule-a-backup), it stops a person with the credentials of the bucket, or a wrong sync,
from a delete of the new files.

> [!CAUTION]
> Do not lock the bucket of the instance (`asterra-<name>-blobs`, or `soldock-blobs` for an instance from before
> the CLI). Asterra deletes and replaces files in it: attachments, drive files, custom emoji, the pictures of
> link previews and the previews of drive files. A lock makes these changes fail with 409.

A lock protects each file only for its first days. The snapshots share the blob files, so a new snapshot also
needs old blob files that the lock no longer protects. Thus a lock does not replace a second copy of the backups.

Put the lock on the bucket of the backups, in a different account. The prefixes below are for a repository at the
root of the bucket. For a repository in a folder, put the folder before each prefix.

1. Lock `asterra-backup.json` with no end. An encrypted repository does not open without it, and the CLI never
   replaces it. Also keep a copy of it with the passphrase.

   ```sh
   npx wrangler r2 bucket lock add my-asterra-backups config "asterra-backup.json" --retention-indefinite
   ```

2. Lock the folders `snapshots/` and `blobs/` for less time than `--keep` keeps a snapshot. For a backup each
   night with `--keep 30`, use 14 days. Each extra backup makes the time that `--keep` covers shorter.

   ```sh
   npx wrangler r2 bucket lock add my-asterra-backups snapshots "snapshots/" --retention-days 14
   ```

   ```sh
   npx wrangler r2 bucket lock add my-asterra-backups blobs "blobs/" --retention-days 14
   ```

3. Sync only after a backup that exits with 0. A failed backup removes its own files, and `asterra backup prune`
   also removes new files that no snapshot uses. If an earlier sync uploaded such a file, the next sync cannot
   delete it while the lock holds it. That sync fails, but nothing is lost. The delete succeeds after the retention.
4. After you add the rules, run one backup and one sync. Make sure that both succeed. A sync tool that uploads a
   file again fails on a locked file.

You cannot empty a bucket that has a lock rule. Remove the rules first, in the dashboard or with
`npx wrangler r2 bucket lock remove`.

## Web Push

Browser notifications for Chat are off until an owner or an admin turns them on in **Admin › Chat**.

1. Open **Admin › Chat**. Find **Device notifications**.
2. Enter a contact address, such as `mailto:admin@example.org`. The push services of the browsers use it
   to contact you about a problem. An `https:` URL is also correct.
3. Select **Turn on notifications**. The Worker makes a VAPID key pair (ECDSA P-256) and keeps it in the
   D1 table `chat_push_settings`. `ENCRYPTION_KEY` seals the private key there, so this step needs the key
   (see [Encryption of stored secrets](#encryption-of-stored-secrets)).
4. Each member turns on notifications for a device in **Settings › Chat notifications**.

- No answer, log or audit line contains the private key. A backup of D1 holds it, sealed with
  `ENCRYPTION_KEY`.
  D1 Time Travel also keeps the earlier rows for its retention period, with a replaced key.
- **Turn off** stops all deliveries at once. The key pair stays, so a later **Turn on notifications** uses the
  same key and the devices stay subscribed. While push is off, the queue drops each delivery job. An open
  Asterra tab still plays the sound of a new message.
- **Replace keys** makes a new key pair. The previous pair stops at once. Each browser subscribes again with
  the new key when Asterra opens next. Until then, that browser gets no notifications. When a push service
  refuses the old key (HTTP 401 or 403), the Worker removes that subscription.
- To read the settings with an API token, the token needs `directory.read`. To change them, it needs
  `directory.write`.
- A directory reset deletes the key pair. Turn on notifications again after the reset. If the deprecated
  secrets are still set, they apply again after the reset, so delete them after you store the pair.

### Upgrade from the VAPID secrets

Older deployments set the Worker secrets `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT`.
These secrets are deprecated.

On upgrade, migration `0039_chat_push_settings.sql` adds the table `chat_push_settings` with no key pair.
The deploy applies it. While the table has no key pair and all three secrets are set, the secrets stay in use.

1. Open **Admin › Chat**. The card tells you that the Worker secrets supply the key pair.
2. Select **Store in database**. The Worker copies the key pair and the contact address of the secrets.
   The devices stay subscribed.
3. Delete the three secrets in **Settings › Variables and Secrets** of the dock Worker.

Any first change in Admin › Chat copies the state and the contact address of the secrets. **Store in
database** and **Turn off** also copy the key pair. **Replace keys** makes a new pair, so each device
subscribes again. After the first change, the Worker does not read the secrets.

The key pair moves from an encrypted Worker secret to a column in D1. The Worker seals the private key in
that column with `ENCRYPTION_KEY`, so set `ENCRYPTION_KEY` before you select **Store in database** (see
[Encryption of stored secrets](#encryption-of-stored-secrets)). Without it, the change fails, and the secrets
stay in use.

The deploy creates the queue `<prefix>-chat-push`. The room sends its recipients in groups of up to ten.
Each eligible device then gets a separate delivery job.
The consumer checks the subscription, room membership and notification settings before each attempt.
It encrypts the message location and the unread count for the device.
A failed request gets up to five retries. An HTTP 404 or 410 removes that subscription.
The job and the push service each have a time limit of one hour from the original message.

## AI

Asterra uses Workers AI through Cloudflare AI Gateway, in your own Cloudflare account. The features are
inbox auto labels and sign-in codes. AI is off until an owner or an admin turns it on in **Admin › AI**.

1. In the Cloudflare dashboard, open **AI › AI Gateway**. Create a gateway, for example `asterra`. You
   can also use the gateway ID `default` and not create a gateway.
   - Cloudflare creates the gateway `default` at its first authenticated request. **Test connection** in
     step 5 sends that request.
   - Thus the dashboard does not show `default` before step 5. This is the expected result.
2. In the settings of the gateway, turn on **Authenticated Gateway**. A new gateway, and the gateway
   `default`, have it on already.
3. Create an API token with the permissions **Workers AI: Read** and **AI Gateway: Run**, for your
   account only.
4. In **Admin › AI**, enter the account ID, the gateway ID and the API token. Save the settings.
5. Select **Test connection**.
6. Allow the models, choose the model of **Inbox auto labels**, set the monthly budget, and turn on AI.
7. Each person turns on auto labels for their mailbox in Mail, in **AI features** of the mailbox settings
   (the gear in the header of Mail). The same section chooses the labels.
8. To show the copy button for sign-in codes, turn on **Sign-in codes** and choose its model. Each person
   turns on **Copy button for sign-in codes** in **AI features** of the mailbox settings.
9. Optional: under **New mailboxes**, select the features that each new mailbox of a person and each new
   team mailbox start with. Mailboxes that exist do not change. People can turn a feature off in Mail.

- Asterra keeps the token in the AI settings in D1, as it keeps the signing secrets of webhooks: sealed with
  `ENCRYPTION_KEY`. A save of the token needs that key (see
  [Encryption of stored secrets](#encryption-of-stored-secrets)). No API answer and no log contains it. Admin › AI shows only that a token is saved, with **Replace** and
  **Remove**. Without a token, AI makes no calls, and auto labels use their rules only.
- To keep the token out of D1, set it as the Worker secret `AI_GATEWAY_TOKEN` instead
  (`wrangler secret put AI_GATEWAY_TOKEN --name <worker>`). A token saved in Admin › AI wins over the
  secret.
- Only Workers AI models are on the list, so the AI stays in Cloudflare.
- AI stops when the estimated cost of the month (UTC) reaches the budget. The estimate uses the
  published Workers AI prices. The AI Gateway dashboard is the source for billing.
- Each request asks the gateway to keep no request or response body (`cf-aig-collect-log-payload:
  false`), so the gateway log has no mail text. It keeps the metadata: the model, the status, the
  tokens, the cost and the duration. The usage of Admin › AI does not need the bodies.
- The header does not change what Logpush exports. If you turn on Logpush for the gateway, examine
  that export separately: it can hold the request and response bodies, encrypted with your key.
- A gateway created before 24 September 2026 uses Legacy Logs. After the first deploy, send one
  synthetic mail that gets a classifier call, and confirm that its log entry in the gateway has no
  body.
- The deploy creates the queue `soldock-mail-autolabel`. Migration `0028` adds the AI tables, and
  migration `0047` adds the settings of sign-in codes: run `wrangler d1 migrations apply` as for each
  migration. Sign-in codes use the same queue.
- For local work, enter a token in Admin › AI of `wrangler dev`, or put `AI_GATEWAY_TOKEN=<token>` in
  `apps/dock/.dev.vars`. Never commit that file.

## Meet

Meet sends audio and video through the Cloudflare Realtime SFU, in your own Cloudflare account. Asterra keeps the
meetings, the lobby and the admission. Meet is off until it has an SFU app. Do these steps once for each
environment.

1. In the Cloudflare dashboard, open **Realtime › Serverless SFU**. Create an app, for example `asterra-meet`. Use a
   different app for each environment. Copy the **App ID** and the **App Secret**.
2. In **Realtime**, open the TURN service. Create a TURN key, for example `asterra-meet-turn`. Copy the **Key ID**
   and the **API token** of the key.
3. As an owner or an admin, open **Admin › Meet**. Enter the App ID and the App Secret under **Realtime SFU app**,
   and the Key ID and the API token under **TURN key**. Select **Save Meet settings**.
4. Select **Test connection**. Each line must say that Cloudflare answered.
5. Open **Meet** in the app, create a meeting link, and join it from a second browser.

As an alternative to step 3, set the values as Worker secrets of each environment:

```sh
wrangler secret put REALTIME_APP_ID --name <worker>
wrangler secret put REALTIME_APP_SECRET --name <worker>
wrangler secret put REALTIME_TURN_KEY_ID --name <worker>
wrangler secret put REALTIME_TURN_KEY_TOKEN --name <worker>
```

For an instance of the CLI, the Worker is `asterra-<name>`. A pair that is saved in Admin › Meet replaces the pair
of Worker secrets. A pair that is not saved there comes from the Worker secrets. So to stop Meet, remove the values
in both places. Admin › Meet shows where each pair comes from, never the value of a Worker secret.

You can also create the app and the key with the API, with a token that has **Realtime Admin** (or **Calls
Write**): `POST /accounts/{account_id}/calls/apps` gives `uid` (the App ID) and `secret` (the App Secret), and
`POST /accounts/{account_id}/calls/turn_keys` gives `uid` (the Key ID) and `secret` (the API token).

- The App Secret has full control of the SFU app. The Worker sends it only to the Realtime API, and no API answer, log
  or browser gets it. The SFU has no access control of its own, so each call of a browser goes through the Worker,
  which checks that the participant is admitted.
- Without an SFU app, `meet.create_meeting` and a join give `unavailable`, and the page of a link says that Meet is
  not set up.
- The Worker seals the App Secret and the TURN key token in D1 with `ENCRYPTION_KEY` (`meet_settings`, migration
  `0044`). A save of a secret needs that key. See
  [Encryption of stored secrets](#encryption-of-stored-secrets).
- A change of the SFU app during a call makes each participant connect again on the new app. Asterra cannot close
  the tracks of the old app, so they end on the old app by themselves. Change the SFU app when no call runs.
- The TURN key is optional. Without it, browsers get only the STUN server of Cloudflare. A network that blocks UDP, such
  as some company or hotel networks, then cannot carry the media. With it, each admitted participant gets a TURN
  credential that ends after 12 hours.
- Cost: the SFU and TURN cost $0.05 for each GB that Cloudflare sends to the browsers. The first 1,000 GB of each month
  are free, for the SFU and TURN together. TURN traffic to the SFU is not counted again. Each participant receives the
  tracks of each other participant, so the traffic grows with the square of the size of a call.
- The deploy adds the Durable Object class `MeetingDO` (migration tag `v7` in `wrangler.jsonc`) and the D1 table
  `meet_settings` (migration `0044`: run `wrangler d1 migrations apply` as for each migration). It needs no R2 bucket
  and no queue.
- `REALTIME_API_BASE` is optional, for tests only: the Worker accepts only an https URL or a loopback URL there.
- For local work, save the values in Admin › Meet, or put the Worker secrets in `apps/dock/.dev.vars`. Never commit
  that file.

## Feedback

Feedback lets a person report a bug or send an idea from the web app. Each report goes to the public website of
Asterra (`FEEDBACK_SITE_URL` in `packages/contracts`, today `https://dev.asterra.org`) as a post. Feedback is off
until an owner or an admin turns it on in **Admin › General**. There is no token and no repository to set.

1. In **Admin › General**, select **Let people send feedback**, and save.
2. The rail of the web app now shows **Feedback**.

What happens to a report:

1. The person writes the report, examines the preview, and selects **Send**. The instance sends the post to the
   website. Nothing is public yet.
2. The dialog shows **Open the website**. On that page, the person reads the post, completes a Turnstile check, and
   sends it for review. A link that nobody opens in 48 hours stops, and the website deletes the post.
3. A maintainer of the website publishes or hides the post. A published post is public at `/feedback`, where each
   visitor can vote it up or down.

- **A published post is public.** Each person on the internet can read the title, the text, the name (only when
  the person selects it), the Asterra version, the page kind, and the attachments. The dialog warns the person,
  shows the exact post, and needs a confirmation before the send.
- The host of the instance, the report id and the browser go only to the maintainers. The links of the
  attachments name the host. The post never has the address of the person. Agents and service accounts cannot send
  feedback.
- Screenshots and recordings stay in R2 on your instance. The post links to
  `https://<host>/dl/feedback/<id>/<token>`, which opens with no sign-in. An instance behind Cloudflare Access
  gives links that the maintainers and the visitors cannot open.
- An owner or an admin can remove an attachment with `feedback.delete_attachment`. Its link stops at once.
- The cron removes an attachment that no report holds after 24 hours, and the attachments of a report after
  180 days.
- A person can send 5 reports in one hour and 20 in one day. The organization can send 200 in one day.
- Migration `0042` adds the feedback tables: run `wrangler d1 migrations apply` as for each migration.

### Upgrade from feedback on GitHub

Before this change, each report became a GitHub issue. Migration `0048` changes that:

- It removes the stored GitHub token.
- It keeps the repository and the issue columns, so a rollback to the Worker from before still works. That
  Worker sees no token and sends nothing. A later release removes these columns.
- It turns feedback off one time, because the reports go to a different place. To use feedback, turn it on again
  in **Admin › General**.
- The issues that GitHub has stay on GitHub. You can remove the old GitHub token on GitHub.

## Mail

The dock Worker receives mail through Email Routing and sends mail through Email Service. Do these
steps once for each instance, in its Cloudflare account. Do them after the install, because Email
Routing can route only to a Worker that exists.

| Instance | Mail domain | Dock host | Worker |
| --- | --- | --- | --- |
| `development` | `soldock.org` | `work.asterra.org` | `soldock-dock-dev` |
| An instance of `npx asterra install` | your domain | your host | `asterra-<name>` |

The Email Routing rule is a dashboard step. The wrangler `addresses` key can make it, but that key is
top-level only and applies to each instance. So it cannot hold a rule for one instance.

1. Choose a domain you own for email. Enter it during first-run setup below.
   The directory database stores mail domains. Owners and admins manage them under **Admin › Email domains**.
   Changes need no environment variable or new deployment. Mail between addresses on saved domains stays inside Asterra.
2. Receive: in the dashboard, open the mail zone, then **Email › Email Routing**.
   - Turn on Email Routing. It adds the MX and SPF records. Remove MX records that point to other
     providers.
   - Under **Routing rules**, set the **Catch-all address** action to **Send to a Worker** and select
     the dock Worker (`asterra-<name>`, or `soldock-dock-dev`). Catch-all works only on an apex domain.
   - The Worker rejects mail for unknown addresses during the SMTP session, so a catch-all does not
     accept mail for addresses that do not exist.
3. Send: onboard the mail domain to Email Service (**Email › Email Service**). Publish the DKIM,
   SPF and DMARC records that it shows, and wait until each one is verified. Publish DMARC
   `p=quarantine` or stricter before the first send.
4. Confirm `MAIL_AUTHSERV_ID`: send a message from an external account, and read the topmost
   `Authentication-Results` header of the raw message in R2 (`<prefix>-blobs`, key
   `mail/raw/<mailbox id>/<sha256>`). Its first token must equal `MAIL_AUTHSERV_ID`. If it does not,
   change the var: the mailbox ignores results from any other server.
5. First-run setup (once). `npx asterra install` does this step: do it by hand only for an instance
   without the CLI. Until setup runs, the dock host shows a setup page, and the deploy job summary shows
   "First-run setup: not done".
   1. Make a random token with at least 32 characters, for example with `openssl rand -hex 32`. A
      shorter token keeps setup off.
   2. In the dashboard, open **Workers & Pages ›** the dock Worker **› Settings › Variables and
      Secrets**, and add the secret `SETUP_TOKEN` with that token.
   3. Open `https://<dock-host>/` (development: `https://work.asterra.org/`). Enter the token, then select **Continue**.
      Select **Set up without a reset**. Enter your name, email domain, mailbox name, and a password
      of at least 12 characters. Select **Create the owner**.
   4. The page signs you in. Setup creates no API token. To sign in on a different browser, use your
      address and your password. For the API and MCP, create a token in **Settings › API tokens**.
      Only the owner can reset the sign-in of the owner. Thus create a token with every scope, and keep
      it in a password manager as a recovery token ([Recover a sign-in](#recover-a-sign-in)).
   5. Optional: set up two-step verification. Scan the QR code with an authenticator app, and enter
      the code. You can also do this later in **Settings**, or select **Skip for now**.
   6. Delete the `SETUP_TOKEN` secret.
   7. Create people and agents under **Admin › Members** with **New member**. For a person, keep
      **Invite link** selected. After the create, copy the link and send it to the person only. The person
      opens it, chooses a password, and is signed in. Then the person can add a passkey and two-step
      verification, or skip them. The link works one time, for 7 days. To make a new
      link, open the person and select **New invite link** under **Reset sign-in**. You can also select
      **Set a password** and give the first password to the person, who can change it in **Settings**. A
      person gets no API token. The person creates tokens in **Settings**.

   `curl` does the same setup without a browser. The response holds the owner. It holds no API token and
   gives no session. Then sign in at the host in a browser, and create tokens in **Settings › API tokens**.
   Do not write the token or the password in the command: the shell keeps a
   history of commands, and other users of the computer can see the arguments of a process. Put the
   header and the body in two files that only you can read, and delete the files after the call:

   ```sh
   umask 077
   "${EDITOR:-vi}" setup-header.txt   # one line: authorization: Bearer <SETUP_TOKEN>
   "${EDITOR:-vi}" setup-body.json    # {"mail_domain":"example.com","display_name":"Your Name","address":"you@example.com","password":"<a password of at least 12 characters>"}
   curl -X POST "https://<dock-host>/auth/setup" \
     -H @setup-header.txt -H "content-type: application/json" --data @setup-body.json
   rm setup-header.txt setup-body.json
   ```

   To turn on two-step verification with an API token, call `account.create_totp_secret`, add the
   `otpauth_uri` to an authenticator app, and send a code to `account.enable_totp`.

   After you delete the token, the setup page does not show again. While the token exists and accounts exist,
   the page offers **Continue with the existing accounts** in place of **Set up without a reset**.

Email Service is in beta, and its terms and quotas are for transactional mail. No test showed that it
can carry person-to-person mail.

Messages that the Worker sends with `send_email` show as "dropped" in the Email Routing summary.
That is expected: they leave through Email Service, not through a routing rule.

### Manage email domains

Open **Admin › Email domains** to add or remove domains.
A domain with mailbox addresses cannot be removed.
Configure Email Routing, Email Service, and DNS for each added domain as described above.
The saved list does not confirm that mail delivery is ready.

On upgrade, migration `0003_mail_domains.sql` copies domains from existing mailbox addresses into settings.
Add any unused domains from the old `MAIL_DOMAINS` configuration on the Admin page. Asterra no longer reads that variable.

### The Screener

The Screener holds the first mail from a new sender outside the organization out of the inbox. A person
in the mailbox screens the sender in or out, and the sender is not told.

- Open **Admin › Mail** to turn the Screener on or off by default. The default applies to each mailbox of
  a person and each shared mailbox whose Screener setting follows the organization.
- The members of a mailbox can choose **On** or **Off** in the settings of the mailbox. That choice wins
  over the default.
- The Screener never applies to the mailbox of an agent or a service account.
- Senders that a mailbox wrote to, replies to its mail, and senders with earlier mail in the mailbox come
  to the inbox. So when you turn on the default, only new senders wait.
- When you turn the default off, each mailbox that follows it moves its waiting mail to the inbox at its
  next mail from outside.

On upgrade, migration `0031_mail_settings.sql` adds the table `mail_settings` with the Screener off.
The deploy applies it. No mailbox changes until an owner, an admin or a member turns the Screener on.

### Address format

**Admin › Mail** also has **Address format**. When it is on, **New member** fills in the address of a new
person from the display name. It is on at the start.

- Select the format: `ada.lovelace`, `ada` or `alovelace` for Ada Lovelace.
- You can change the address before you create the person. When you clear the field and then change the display name, the fill starts again.
- The form does not fill the address of an agent or a service account.
- Under the address, green text tells you that the address is available. Red text tells you why it is not.
  The address can belong to a different member, a shared mailbox or an archived member, or it can use a
  domain that is not saved.

On upgrade, migration `0036_address_format.sql` adds the format to `mail_settings`, on, with `first.last`.

### Auto delete

**Admin › Mail** also has **Auto delete**. When it is on, Asterra erases mail that stayed in Trash or Spam for a
number of days. Other mail always stays. It is off at the start.

- Select **Erase old mail in Trash and Spam in each mailbox**, and enter the number of days (1 to 3,650). The
  default is 30. The setting applies to the mailboxes of people, agents and service accounts, and to shared
  mailboxes.
- Select **Let each mailbox choose its own setting** to permit a different setting in a mailbox. A person then
  changes the days, or turns auto delete on or off, in the settings of the mailbox. The mailboxes of agents and
  service accounts always use the setting of the organization.
- When you clear that check box, the setting of the organization applies to each mailbox again. Asterra keeps the
  choices of the mailboxes, and uses them again when you select the check box again.
- Each mailbox looks at its Trash and Spam one time each day. So a change can take one day.
- The audit log has a line `mail.auto_delete` with the number of erased messages.

Nobody can restore erased mail in Asterra. Your backups hold the mail until you delete their snapshots.

On upgrade, migration `0068_mail_auto_delete.sql` adds the setting to `mail_settings`, off, with 30 days. The object
of each mailbox adds its part at its next start. The days of the mail that is in Trash or Spam at that time start then.

### Start fresh from setup

A valid `SETUP_TOKEN` shows the setup page even when accounts exist or the directory has an old schema.
The page checks setup before it checks the session. An old session therefore cannot hide the reset option.

1. Set the Worker secret `SETUP_TOKEN` to a random value with at least 32 characters.
2. Reload the dock host. Enter the token, then select **Continue**.
3. After the server accepts the token, select **Start fresh**. Enter the details of the new owner.
4. Select **Review fresh start**. Read the confirmation, then confirm the reset.
5. The page signs you in. Delete the `SETUP_TOKEN` secret to disable further resets. The reset creates no
   API token: create a recovery token in **Settings › API tokens**.

The reset deletes all directory accounts, addresses, API tokens, sessions, and passwords.
Saved mail domains stay in place. Setup adds the new owner domain in the same transaction.
It recreates the directory schema and creates the new owner in one D1 transaction.
If that transaction fails, the old directory stays intact.
R2 messages, queues, and mailbox Durable Objects stay in place. New accounts cannot access old mail.
The drives, files, docs and sheets of the old accounts also stay in place. New accounts get new, empty drives and cannot open the old ones.
The rooms and the messages of Chat also stay in place. The reset empties the room index, so new accounts cannot find, open or join the old rooms.
The reset blocks new accounts, pauses the old mailboxes, and waits for active sends before it replaces the directory.
It then cancels the remaining old outboxes. Mailboxes resume if the directory transaction fails.
If a reset stops before cleanup, retry after ten minutes. The expired lease permits another reset.
Mail that Email Service already accepted cannot be recalled.

Select **Set up without a reset** to create an owner only when the directory is empty.
When accounts exist, select **Continue with the existing accounts** to keep them. The app opens, or the sign-in page shows.
A token alone never deletes data. The reset needs the token and `start_fresh: "DELETE DIRECTORY"` in `POST /auth/setup`.

D1 records applied migrations by filename. A change to an applied migration does not change an existing database.
The reset can replace the old directory schema without `principals.sign_in_email`.
Keep applied migrations unchanged in future schema changes. Add a new migration file instead.
Add each new migration to the bundled reset schema in `apps/dock/src/identity/setup.ts` too.

### Upgrade to password sign-in

Migration `0004_password_sign_in.sql` replaces sign-in codes by email with passwords and optional
two-step verification. The old Worker keeps working between the migration and the deploy, and you can
deploy the old Worker again, but it cannot send sign-in codes: the migration deletes the old sign-in
emails. Accounts, addresses, API tokens, and browser sessions stay. Nobody has a password after the
migration. Do one of these steps:

- In a browser session from before the upgrade, open **Settings** and set a password. Each page shows
  a notice until you do.
- With an owner API token that has every human scope, call `account.set_password`:

  ```sh
  curl -X POST "https://<dock-host>/api/v1/account/password" \
    -H "authorization: Bearer <owner API token>" -H "content-type: application/json" \
    -d '{"password":"<a password of at least 12 characters>"}'
  ```

Then sign in. Open each other person under **Admin › Members**. Under **Reset sign-in**, set a password, or
select **New invite link** and send the link to the person.
Without a session or an owner token, start fresh with `SETUP_TOKEN`.

### Upgrade to permissions on the service account

Migration `0026_service_access.sql` moves the scopes of a service account from
each token to the account. After it, each token of an account has the scopes of the
account. The migration also copies the resource limits of the tokens. The Worker does not use these
limits now: see [Access follows membership](#access-follows-membership).

What the migration does to an account that has tokens:

- The account gets each scope of its live tokens (not revoked and not expired). So a token with fewer
  scopes gets the scopes of the other live tokens of its account.
- An account without a live token has no scope. Set its scopes before you create a token.

After the deploy, open each service account under **Admin › Members**, and examine **Permissions**.
Remove each scope that the account does not need.

What changes for a script that calls the API:

- `directory.create_service_account` needs `scopes`.
- `account.create_api_key` refuses `scopes` for a service account, and it has no `resources` field. Set
  the scopes with `directory.set_agent_access` (the name since migration `0027`).
- `account.list_api_keys` has no `resources` field. The tokens of
  `directory.get_agent_access` have no `scopes` and no `resources`: the account has the scopes.

Between the migration and the deploy, the old Worker keeps working with the scopes and the limits of
each token. A service account or a token that the old Worker creates in that time has no scope on the
account after the deploy: set the scopes of the account. A rollback past migration `0027` is not
supported ([Upgrade to permissions on the agent](#upgrade-to-permissions-on-the-agent)).

### Upgrade to permissions on the agent

Migration `0027_agent_access.sql` moves the scopes of an agent from each API token
and each OAuth connection to the agent, as `0026` did for a service account. After it, each token and each
connection of an agent has the scopes of the agent. A token of a person keeps its own
scopes.

What the migration does:

- It adds `principals.agent_scopes` and `agent_resources`, and copies the scopes and the limits of each
  service account into them. A service account keeps its scopes. `service_scopes` and
  `service_resources` stay for the old Worker, and the new Worker does not read them. The Worker does not
  use `agent_resources` now ([Access follows membership](#access-follows-membership)). Migration `0034`
  removes these three columns ([Remove the old access columns](#remove-the-old-access-columns)).
- Each agent gets each scope of these credentials, so no client of the agent loses a scope:
  - its live API tokens (not revoked and not expired)
  - its live OAuth connections (not revoked, and the refresh token did not expire)
  - its approved OAuth codes that a client did not use yet
- A token or a connection with fewer scopes then gets the scopes of the other live credentials of its
  agent.
- An agent without a live credential has no scope. Its sponsor, an owner or an admin sets its scopes
  before a client connects or uses a new token.

After the deploy, open each agent under **Admin › Members**, and examine **Permissions**. Remove each
scope that the agent does not need. A scope that you remove stops the webhooks of the agent that need
it.

What changes for a client that calls the API:

- `directory.set_service_account_access` is now `directory.set_agent_access`
  (`POST /api/v1/directory/agents/{principal_id}/access`), and `directory.get_service_account_access` is
  now `directory.get_agent_access` (`GET` on the same path). They work for an agent and for a service
  account. The sponsor of an agent, an owner or an admin calls them. For a service account, only an
  owner or an admin calls them. A sponsor that a parallel change replaced gets `conflict`. The `tokens`
  of `directory.get_agent_access` lists live API tokens only.
- `directory.create_principal` has no `key_scopes`. An agent needs `scopes`, and the first token of the
  agent has no scopes of its own. A person with `scopes` gets `invalid`.
- `account.create_api_key` refuses `scopes` for a token of an agent (`invalid`). A token of a person still
  needs `scopes`. `account.list_api_keys` shows the scopes of the agent for a token of an agent.
- `oauth.approve_authorization` needs `scopes` with `new_agent`, and refuses `scopes` with `agent_id`
  (`invalid`). `OAuthGrant.scopes` and the `scope` of a token response show the scopes of the agent.
- `oauth.add_grant_scopes` is removed. To add or remove a scope of a connection, change the agent with
  `directory.set_agent_access`.
- In the contracts, `SERVICE_ACCESS_LIMITS` is now `AGENT_ACCESS_LIMITS`. `ServiceResources` and
  `SERVICE_RESOURCE_LIMITS` are gone ([Access follows membership](#access-follows-membership)).
- A change of the scopes closes the sockets of each token and each OAuth token of the agent
  with code `4001` (`reconnect`). The events sockets close at once, and each other socket at its next
  check. A client opens a new socket with the same credential. A token of a service account also gets
  `4001` now, not `4003` (`ended`).

The migration only adds, so the old Worker keeps working between the migration and the deploy, with the
scopes of each token and each connection. A token, a connection or an agent that the old Worker creates in
that time has no scope on the agent after the deploy: set the scopes of the agent. A change of the access
of a service account that the old Worker saves in that time is lost. A rollback to a Worker from before
this migration is not supported: it gives each token of an agent its old scopes, and a new token none. Fix a
problem with a new deploy.

### Scopes of a member of a team mailbox

Migration `0029_mailbox_member_scopes.sql` adds the scopes of each member of a team mailbox: `mail.read`,
`mail.modify` and `mail.send`. An owner or an admin sets them under **Admin › Shared mailboxes**, for a
person, an agent and a service account.

- The migration only adds a column. Each member from before the migration keeps the three scopes, so no
  member loses access. The old Worker keeps working between the migration and the deploy.
- `directory.add_team_mailbox_member` and `directory.create_team_mailbox` now also change an agent or a
  service account that they add. It gets each scope of its membership that it does not hold. A script
  that added an agent and then called `directory.set_agent_access`
  for the mailbox can stop the second call.
- The credential that adds an agent must hold each scope of the membership. A script with a narrow token
  must send `scopes` that its token holds, or get a token with the mail scopes.
- [Agents](agents.md#team-mailboxes) has the rules.
- [Agents](agents.md#access-of-an-agent) has the rules.

### Scopes of a member of a room

Each member of a room has scopes in the room: `chat.read`, `chat.write` and `chat.add_members`. The owner
of the room sets them in the members dialog. No migration of the directory is necessary: each room object
adds its column at its next start.

- A person keeps each scope, so nothing changes for a person.
- **An agent or a service account can no longer add members to a room,** also in a room where it is a
  member now. The owner of the room gives it `chat.add_members` (`chat.set_member_scopes`). A script that
  adds members with a token of a service account needs this change for each of its rooms.
- `chat.create_room`, `chat.add_members`, `chat.set_member_scopes`, `chat.open_dm` and
  `chat.open_group_dm` now also change an agent that the caller manages: it gets the chat scopes of its
  membership that it does not hold. The credential needs `directory.write` for this change.
  Send `scopes: ["chat.read"]` to `chat.add_members` for a member that only reads.
- When the owner of a room leaves, a person becomes the owner before an agent that joined first.
- [Agents](agents.md#members-of-a-room) has the rules.

### Access follows membership

This change removes the resource limits of agents and service accounts. After this upgrade, each agent
and each service account reaches each team mailbox, shared drive and room that it is a member of. Before
this upgrade, an account with limits did not reach a membership outside its limits. The membership says
where an account can act. The role or the member scopes of the membership say what it can do there.

Do these steps before the deploy, in the old version:

1. Open each agent and each service account in **Admin › Members**.
2. Read **Access**. It marks each membership that is **Not in the limits**. The list of rooms shows at
   most 200 rooms: for an account with more rooms, read the members of each room.
3. Remove each membership that the account must not use. Do this in the settings of that mailbox, drive
   or room.
4. Read **Shared directly in Drive** on the same page. An account with limits did not reach these items.
   After the upgrade, it reaches each one. Remove each grant that the account must not use
   (`drive.unshare_item`, or **Share** on the item in Drive).
5. Each account always reaches its own mailbox and its own drive after the upgrade, with the scopes that
   it holds. Before, limits that did not name them stopped that. Take a mail scope or a Drive scope from
   an account that must not use its own mailbox or drive.

What changes for a script that calls the API:

- `directory.create_principal`, `directory.create_service_account` and `oauth.approve_authorization`
  have no `limits`. A call that sends `limits` gets `invalid`.
- `directory.set_agent_access` takes `principal_id` and `scopes`, and `scopes` is necessary. A call that
  sends `resources` gets `invalid`. The result has `principal_id` and `scopes`.
- `directory.get_agent_access` and `account.whoami` return no `resources`.
- An entry of `agent_access_changes` has `principal_id` and `scopes_added`. It has no `limits_widened`.
- `drive.add_shared_drive_members` and `drive.create_shared_drive` give an agent that the caller manages
  the Drive scopes of its role that it does not hold. The credential must hold `directory.write` and each
  scope that the agent gets. The results have `agent_access_changes` and `agent_access_pending`.
- `agent_access_pending` names an agent only when a parallel change of its access defeated the write. A
  later call for the member completes it.
- A person who does not manage an agent can still add it to a room or a shared drive. The agent then
  uses the resource with the scopes that it holds, and gets no new scope.
- `chat.join_room` accepts each person. An agent or a service account gets `forbidden`, unless the public
  room is open to its kind (`chat.set_room_access`). Else a person who is a member adds it with
  `chat.add_members`.
- These are now open to each agent that holds the scopes. Before, an agent with limits got `forbidden`.
  - `chat.create_room`, `chat.open_dm` and `chat.open_group_dm`
  - the chat operations across rooms: threads, activity, sections, saved messages, scheduled messages,
    reminders, drafts and notification settings
  - the chat webhooks
  - the events socket `/ws/events`
- A remove from a room, a shared drive or a team mailbox changes nothing on the account of the agent.
- The audit target of `directory.set_agent_access` is `<id>:<scopes>`. The audit target of
  `directory.create_principal` and `directory.create_service_account` is the id of the principal.
- In the contracts, these exports are gone: `AgentResources`, `AGENT_RESOURCE_LIMITS`,
  `defaultAgentResources`, `RESOURCE_RULES`, `resourceRefusal`, `allowsResource` and `listedIds`. An MCP
  resource definition has no `restricted` field.

What changes in storage:

- No D1 migration is necessary. The column `principals.agent_resources` stays in the table, and the
  Worker does not use it. Migration `0034` removes it later
  ([Remove the old access columns](#remove-the-old-access-columns)).
- The table `limit_drops` of each room object and each drive object stays, and the Worker does not use it.
  The column `added_version` of the members of a drive object stays too.

A rollback to the Worker from before this change makes the old limits of each old account apply again.
An account from after the upgrade has no limits there. The old Worker finds its tables and its columns,
because this change removes none of them. After migration `0034`, this rollback is not supported.

The new Worker does not change the old limits. So after a rollback:

- An old account with limits does not reach a room or a drive that it became a member of after the
  upgrade. A person who manages it adds it again.
- The old limits of an account still name a room or a drive that it left after the upgrade. Read the
  limits of each account, and remove such a room or drive.

[Agents](agents.md#access-of-an-agent) has the rules.

### An agent asks before it adds an agent

An agent or a service account can no longer make a different agent or service account a member of a
room. It asks with `chat.request_member`, and a person who manages that account approves or denies the
request. A person adds an agent as before.

Migration `0030_chat_member_requests.sql` adds the table `chat_member_requests` for the requests. Apply
it with `wrangler d1 migrations apply`, as for each migration. The migration only adds a table, and the
old Worker does not read it.

What changes for a script that calls the API with an API token of an agent or a service account:

- These calls get `forbidden` and change nothing when a new member is a different agent or service
  account:
  - `chat.create_room` with such a member in `member_ids`
  - `chat.add_members`
  - `chat.open_dm`
  - `chat.open_group_dm`
- A member from before this change stays a member. A direct message from before stays too, and
  `chat.open_dm` returns it.
- To add an agent or a service account to a room, the script calls `chat.request_member` with `room_id`
  and `principal_id`. Its membership of the room needs `chat.add_members`, as for `chat.add_members`.
- `chat.list_member_requests` returns the requests of the script that wait for an answer. After the
  answer, the request is not in the list, and `chat.get_room` tells if the account is a member.
- No request exists for a direct message. Two agents cannot start a direct message with each other.
- An agent that owns a room cannot give `chat.add_members` to a different agent or service account
  with `chat.set_member_scopes`. A person who owns the room can.
- A script with a token of a person adds an agent as before.

A person answers a request in **Activity**, or on the page of the account in **Admin › Members**.
[Agents](agents.md#an-agent-asks-before-it-adds-an-agent) has the rules.

A rollback to the Worker from before this change works. That Worker does not know the activity kind
`member_request`. Its `chat.list_activity` finds no message for such an item, so it removes the item as old.
The waiting requests stay in the table of the migration, and that Worker does not use them. An agent can
then add an agent to a room again, until the next deploy of this change.

### An agent asks before it shares an item with an agent

An agent or a service account can no longer share a Drive item with a different agent or service
account. It asks with `drive.request_share`, and a person who manages that account approves or denies
the request. A person shares an item as before.

Migration `0032_drive_share_requests.sql` adds the table `drive_share_requests` for the requests. Apply
it with `wrangler d1 migrations apply`, as for each migration. The migration only adds a table, and the
old Worker does not read it. The object of each principal also adds the column `item_json` to its
activity list at its next start. The rows of the list stay.

What changes for a script that calls the API with an API token of an agent or a service account:

- `drive.share_item` gets `forbidden` and changes nothing when `principal_id` is a different agent or
  service account. A grant from before this change stays.
- To share an item with an agent or a service account, the script calls `drive.request_share` with
  `item_id`, `principal_id` and `role`. The script must be able to share the item, as for
  `drive.share_item`.
- `drive.list_share_requests` returns the requests of the script that wait for an answer. After the
  answer, the request is not in the list, and `drive.list_permissions` tells if the account has the grant.
- An item has at most 20 requests at the same time, and one agent has at most 100. The next one gets
  `conflict`.
- A script with a token of an agent shares an item with a person as before.

What changes for a script with a token of a person:

- `drive.share_item` and `drive.approve_share_request` give the role on the item only. They change no
  scope of the account, and `directory.write` has no part in them. The results have no
  `agent_access_changes`.
- An agent or a service account uses the item with the role of the grant, also without `drive.read` or
  `drive.write`. These operations accept the grant: `drive.get_item`, `drive.list_items`,
  `drive.download_file` (also `GET /dl/drive/…`), `drive.list_versions`, `drive.upload_version`,
  `drive.rename_item`, `drive.restore_version`, `docs.get`, `docs.get_image`, `docs.list_editors`, `docs.update`,
  `docs.edit`, the `comments.*` operations, `versions.list`, `versions.restore`, `versions.create`, `versions.update`, `sheets.list_editors`, and the `sheets.*` operations that read the cells or change the cells, the formats
  or the tabs.
- So each person who can share an item can give an agent access to it: the owner of the item, or a
  manager of its shared drive. The manager of the agent does not take part. Before, an agent without the
  drive scopes could not use a grant.

A person answers a request in **Activity**, or on the page of the account in **Admin › Members**.
With the API, the person calls `drive.approve_share_request` or `drive.deny_share_request`.
[Agents](agents.md#an-agent-asks-before-it-shares-an-item) has the rules.

The drive object of each principal and of each shared drive adds the column `resource` to its grants
(`permissions`) at its next start. Each grant from before has the value 0, and it stays as it was:

- An agent that holds the drive scopes uses an old grant as before.
- An agent without the drive scopes does not use an old grant. A grant that did not work before does not
  start to work.
- To make an old grant work for such an agent, share the item with it again, or approve a new request.
  The share writes the value 1, also on a grant that exists.
- A change of the role of a grant is also a share (`drive.share_item`). So it writes the value 1 too.

A rollback to the Worker from before this change works. That Worker does not know the activity kind
`share_request`. Its `chat.list_activity` looks for such an item in the room with the empty id. No such
room exists, so it removes the item as old. The requests that wait stay in the table of the migration,
and that Worker does not use them. It does not use the column `item_json` either. An agent can then
share an item with an agent again, until the next deploy of this change. After that deploy, the next
call of `drive.request_share` for a request sends its activity item again. That Worker also does not
read the column `resource`. Its inserts name their columns, and the column has a default. Under that
Worker, an agent again needs the drive scopes to use a shared item.

### Resource access for agents

After this upgrade, each shared mailbox, room and shared drive decides what an agent or a service account
can do there. It decides in the same way for a person. An item that a person shares with an agent decides in the same way.
An API token or an OAuth connection only proves the identity of the agent. The account scope editor and the
step that copied the scopes of a membership to the account are gone. See
[Access of an agent](agents.md#access-of-an-agent).

The upgrade gives no account more access than it had. Before it, a call of an agent in a shared resource
needed the scope in its account and in its membership. So each membership of an agent keeps only what both
allowed:

- Migration `0033_resource_access.sql` changes each membership of an agent in a team mailbox to the mail
  scopes that the membership and the account both hold. A membership can then have no scope. A membership
  of a person does not change. Do not change the access of an agent with the old Worker
  between the migration and the deploy of the new Worker. The new Worker does not apply that change to a
  membership.
- Each room object makes the same change for its agent members before its first call after the deploy. An
  agent without `chat.read` on its account leaves the room. An agent without `chat.write` keeps
  `chat.read` only, and an agent that owned the room becomes a member. The next member that the room did
  not narrow becomes the owner. A room without such a member has no owner: an owner or an admin gives it
  one (`chat.admin_assign_owner`). A person who opens a direct message again gives it back to such an
  agent.
- Each drive object makes the same change before its first call after the deploy. An agent without
  `drive.read` on its account loses its role in a shared drive and each item share from before the grants
  for single items (`resource` 0). An agent without `drive.write` becomes a viewer. A grant for a single item
  (`resource` 1) stays as it is: it opened the item without the drive scopes before this upgrade too.
- A list of the rooms or the shared drives of an agent without the read scope asks each room or drive. So
  the list never shows a membership from before that the object did not narrow. The **Access** summary of
  such an agent does the same.
- An agent from before keeps the limit of its account for its personal state in a room. Examples are a
  read marker, a star and a draft. It also keeps that limit when it leaves a room, and when it reads a
  public room that it is not a member of.

The account scopes (`principals.agent_scopes`) now apply only to the own mailbox, the own drive and the
actions that have no mailbox, room or drive. A new agent and a new service account get each scope of their
kind. Nothing writes the account scopes after the creation of an account. An account from before keeps its
narrower list, and its page in **Admin › Members** says so. No operation changes it.

What changes for a script that calls the API:

- `directory.set_agent_access` is gone. `POST /api/v1/directory/agents/{principal_id}/access` and the MCP
  tool `directory_set_agent_access` no longer exist. Change a membership in the settings of the resource.
- `directory.create_principal`, `directory.create_service_account` and `oauth.approve_authorization` take
  no `scopes`. A call that sends `scopes` gets `invalid`. The credential of the call must hold each scope of
  the kind of the new account.
- The results of the membership operations have no `agent_access_changes` and no `agent_access_pending`:
  `directory.create_team_mailbox`, `directory.add_team_mailbox_member`, `chat.create_room`,
  `chat.open_dm`, `chat.open_group_dm`, `chat.add_members`, `chat.set_member_scopes`,
  `chat.approve_member_request`, `drive.create_shared_drive` and `drive.add_shared_drive_members`.
- `ApiKey.scopes` of a token of an agent or a service account, and `OAuthGrant.scopes`, are always empty.
- A credential of a person keeps its own scopes. In a team mailbox, a call of a person still needs the
  scope in the credential and in the membership.
- `directory.get_agent_access` changes nothing, and its `scopes` are the account scopes.
- `directory.get_member_access` (`GET /api/v1/directory/members/{principal_id}/access`) is new. It gives
  the access of each member: a person, an agent or a service account. Only owners and admins read the
  access of a person. The answer has `kind`. For a person, `scopes`, `tokens` and `drive_shared_items` are
  empty, and `chat_rooms` has the public rooms only.
  `directory.get_agent_access` stays as its earlier name for an agent or a service account.
- A grant on a Drive item decides for each operation that names the drive of the item, as for a person. Before,
  only the operations with `itemGrant` accepted the grant of an agent without the drive scopes.
- In the contracts, `AgentAccessChange` is gone. `RESOURCE_SCOPES`, `resourceDecidedScopes` and
  `canTargetSharedResource` are new.
- A subscription of `subscriptions/listen` that watches a shared mailbox, a room or a drive of a
  different principal checks its access before each notification.

The deploy applies the migration while the old Worker runs. In that time, the old Worker can still copy the
scopes of a new membership to an agent. That gives the agent no more than its new membership. A rollback to
a Worker from before this change makes the account scopes limit each membership again, and the narrowed
memberships stay narrow.

### Remove the old access columns

Migration `0034_remove_unused_access_columns.sql` removes three columns of `principals`. The Worker does not
read or write them:

- `agent_resources`: the old resource limits of an agent or a service account. They have no effect since
  [Access follows membership](#access-follows-membership) (jaredwray/soldock#193).
- `service_scopes` and `service_resources`: the scopes and the limits of a service account before
  migration `0027`. That migration copied them to the agent columns
  ([Upgrade to permissions on the agent](#upgrade-to-permissions-on-the-agent)).

The deploy applies the migration while the old Worker runs. A Worker from before
[Access follows membership](#access-follows-membership) reads `agent_resources`. Do these steps:

1. Find the commit of the Worker that runs now. The job summary of the last successful deploy run shows
   it (**Commit**).
2. Make sure that this commit contains jaredwray/soldock#193 (merge commit `ae220eb`):

   ```sh
   git merge-base --is-ancestor ae220eb <commit> && echo "contains #193"
   ```

3. If it does not, first deploy a version that contains jaredwray/soldock#193 and does not have migration
   `0034`.
4. Deploy the version with migration `0034`.

What changes:

- No operation, REST path or MCP tool changes. No access changes: the deleted limits had no effect.
- A rollback to a Worker from after jaredwray/soldock#193 works, because that Worker does not use the
  columns. A rollback to a Worker from before it is not supported. Fix a problem with a new deploy.

### Delegates of the mailbox of a person

Migration `0037_mailbox_delegates.sql` adds the table `mailbox_delegates`. A person can let other people
and agents use the own mailbox, in the settings of the mailbox in Mail (`mail.set_delegate`).

- The migration only adds a table, and the table is empty. So no access changes at the upgrade: the
  mailbox of each person stays private until that person adds a delegate.
- The old Worker keeps working between the migration and the deploy. It does not read the table.
- The scope `mail.share` is new. `mail.set_delegate` and `mail.remove_delegate` need it. A browser
  session has it. An API token of a person from before the upgrade does not have it: create a new token with
  the scope. An agent and a service account cannot hold it.
- An owner or an admin cannot create or rotate a token of a different person that holds `mail.share`: the
  call gets `forbidden`. A script that creates a token with each scope for a different person must leave out
  `mail.share`. The person creates such a token in **Settings › API tokens**.
- A rollback to a Worker from before this change works. That Worker does not read the table, so no
  delegate can use a mailbox, and the rows stay for the next upgrade.
- That Worker does not drop the table in [Start fresh from setup](#start-fresh-from-setup). Delete the rows
  of `mailbox_delegates` before you start fresh with it, or the reset fails.
- [Agents](agents.md#the-mailbox-of-a-person) has the rules for an agent.

### Mailbox aliases

Migration `0040_mailbox_aliases.sql` adds the table `team_mailbox_aliases` and triggers that keep each
address in one place. An owner or an admin can then add aliases to a mailbox, in Admin › Members and in
Admin › Shared mailboxes (`directory.add_mailbox_alias`). Only the owner changes the aliases of the own
mailbox of the owner. A person signs in with the primary address only, not with an alias.

- The migration only adds a table, and the table is empty. No address and no access changes at the upgrade.
- The old Worker keeps working between the migration and the deploy. It has no alias operations.
- A rollback to a Worker from before this change works, with these limits:
  - That Worker delivers mail to an alias of the own mailbox of a principal, because it reads each row of
    `addresses`. It rejects mail to an alias of a team mailbox, because it does not read the new table.
  - The triggers stay, so that Worker cannot give the address of an alias to a new principal or team
    mailbox.
  - That Worker does not know the new table and triggers in [Start fresh from setup](#start-fresh-from-setup).
    Before you start fresh with it, run these statements on the `directory` database, or the reset fails:
    `DROP TRIGGER mail_domain_in_use_team_alias; DROP TRIGGER address_not_team_mailbox_alias;
    DROP TRIGGER team_mailbox_not_alias; DROP TABLE team_mailbox_aliases;`

### Calendar scopes

Calendar adds the scopes `calendar.read` and `calendar.write`. They apply only to the own calendar of the
caller. The calendar of each principal is a new Durable Object class, `CalendarDO` (migration tag `v6` in
`wrangler.jsonc`).

- Nothing writes the account scopes of an agent or a service account after its creation. So migration
  `0038_calendar_scopes.sql` gives each account from before the upgrade `calendar.read` when it holds
  `mail.read`, and `calendar.write` when it holds `mail.modify`. An account with narrower scopes stays
  narrow. A second run of the migration changes nothing.
- The old Worker keeps working between the migration and the deploy. It drops the scopes that it does not
  know.
- A browser session has both scopes. An API token of a person from before the upgrade does not have them:
  create a new token with the scopes.
- A token that creates agents or service accounts, or their API tokens, must hold each account scope of
  the account. After the upgrade, the accounts hold the calendar scopes, so an old token gets `forbidden`.
  Create the token again with the calendar scopes. A browser session already has them.
- A rollback to a Worker from before this change works. That Worker has no calendar routes, and the
  events stay in the objects for the next upgrade.
- [Agents](agents.md#calendar) has the rules for an agent.

### Calendar changes

Calendar sends its changes through webhooks and MCP Events, with the new scope `calendar.webhooks`. The web app gets its
changes from the events socket and `calendar.list_changes`, and stops its poll of 30 seconds.

- Migration `0041_calendar_webhooks.sql` builds `webhook_subscriptions` again, because SQLite cannot change
  the CHECK of its `domain` column. It keeps each row, each `sequence`, the indexes and the mirror triggers.
  Apply it before the deploy. The old Worker reads and writes the same columns, so it keeps working between
  the migration and the deploy.
- The migration gives `calendar.webhooks` to each agent that holds `calendar.read` and `mail.webhooks`. A
  narrow agent stays narrow. A service account never holds a webhook scope. A second run changes nothing.
- An API token of a person from before the upgrade does not have `calendar.webhooks`: create a new token with it.
- During the deploy, the old queue consumer sends a calendar job, which it does not know, to the dead-letter
  queue. That change stays in `calendar.list_changes`.
- A rollback to a Worker from before this change works. The `changes` table stays in each `CalendarDO`.

### Feedback scope

Feedback adds the scope `feedback.write`. No migration changes the scopes of a token.

- A browser session has the scope.
- An API token of a person from before the upgrade does not have it. Create a new token with the scope to send
  feedback with a token.
- Some operations need a credential that holds each scope of a person. Examples are a change of how a person
  signs in (a password, two-step verification, a new token for an account) and `chat.delete_room`.
- An old token that held each scope before the upgrade does not hold `feedback.write`. It now gets `forbidden` for
  these operations. Create the token again. A browser session is not affected.

### Meet scopes

Meet adds the scopes `meet.read` and `meet.write`. They apply only to the meetings that the caller hosts.

- Nothing writes the account scopes of an agent or a service account after its creation. So migration
  `0043_meet_scopes.sql` gives each account from before the upgrade `meet.read` when it holds `calendar.read`, and
  `meet.write` when it holds `calendar.write`. An account with narrower scopes stays narrow. A second run of the
  migration changes nothing.
- The old Worker keeps working between the migration and the deploy. It drops the scopes that it does not know.
- A browser session has both scopes. An API token of a person from before the upgrade does not have them: create a new
  token with the scopes.
- A token that creates agents or service accounts, or their API tokens, must hold each account scope of the
  account. After the upgrade, the accounts hold the Meet scopes, so an old token gets `forbidden`. Create the token again
  with the Meet scopes.
- A rollback to a Worker from before this change works. That Worker has no Meet routes, and the meetings stay in
  their objects until they are deleted.
- [Agents](agents.md#meet) has the rules for an agent.

### Read webhook setup

`webhooks.read` lets a caller list the webhook endpoints that it owns, and the subscriptions of those endpoints.
The result has no signing secret. The scope cannot create, change, delete, rotate or test an endpoint.

- Nothing writes the account scopes of an agent after its creation, except this kind of migration.
  Migration `0053_webhook_read_scope.sql` gives `webhooks.read` to each agent (`service = 0`).
  A service account does not get it. A list that is not a JSON array does not change. A second run changes nothing.
- The old Worker keeps working between the migration and the deploy. It drops the scope that it does not know.
- An OAuth token reads the account scopes on each call. The agent needs no new approval after the migration.
  An MCP client with a stored tool list must connect again, or wait up to 5 minutes.
- A reconnect does not add `mail.webhooks`, `chat.webhooks`, `drive.webhooks` or `calendar.webhooks`.
  Those scopes stay as they were at the creation of the agent.
- A browser session has `webhooks.read`. The migration also gives it to each live token of a person that already
  holds every human scope from before the upgrade. A narrow token stays narrow. Create a new token and select the
  scope when a narrow token needs it. A new token does not select it for you.
- A token that creates an agent, or that connects an app to an agent, must hold each account scope of the agent.
  After the upgrade, each agent holds `webhooks.read`. A full token holds it too. A narrow token gets `forbidden`.
  A browser session already has the scope.
- A rollback to a Worker from before this change works. That Worker drops `webhooks.read` and keeps the endpoints.
- [Agents](agents.md#read-your-webhook-setup) has the rules for an agent.

### Webhook signature scheme

Migration `0046_webhook_signature_scheme.sql` adds the column `signature_scheme` to `webhook_endpoints`. An
endpoint can then sign each POST in the form of Stripe (`stripe`), for a receiver that verifies only that
form ([Agents](agents.md#get-a-webhook-for-new-mail)).

- Each endpoint from before the upgrade gets `standard`. Its POSTs do not change.
- The old Worker keeps working between the migration and the deploy. It does not read the column, and it
  refuses `signature_scheme` in a request.
- A rollback to a Worker from before this change works for each endpoint with `standard`. That Worker signs
  each POST as Standard Webhooks, so a receiver of an endpoint with `stripe` refuses them. After 5 failed
  events in a row, the endpoint is disabled, and a disabled endpoint does not start again.
- So before such a rollback, find the endpoints with `stripe`: `SELECT id, url FROM webhook_endpoints WHERE
  signature_scheme = 'stripe'` on the `directory` database. Deploy the new Worker again before 5 events fail,
  or create these endpoints again after the next upgrade.

### Webhook delivery log

Migration `0049_webhook_deliveries.sql` adds the tables `webhook_deliveries` and `webhook_log_settings`: run
`wrangler d1 migrations apply` as for each migration. Admin › Webhooks shows each POST of a webhook from these
tables.

- The table starts empty. A POST from before the upgrade has no row.
- A row has the status of the POST, and no bodies. Owners and admins can read the rows.
- **Keep the log for** in Admin › Webhooks sets the days of the log: Off, 1, 3, 7, 14 or 30. The default is 7.
  Off writes no rows, and the next cleanup removes the rows that exist.
- A capture keeps the request body and the first 2048 bytes of the answer of the receiver, for 24 hours. An owner
  or an admin starts it for a time, for each POST, one user or one endpoint.
- The hourly cron removes the bodies after 24 hours, the rows older than the days of the log, and the oldest rows
  above 200 000.
- The old Worker keeps working between the migration and the deploy. It does not use the table.

### Webhook endpoint owner

Migration `0051_webhook_endpoint_owner.sql` adds the column `owner_id` to `webhook_endpoints`. A sponsor can
then create an endpoint for an agent, and the agent sees, changes and deletes it
([Agents](agents.md#get-a-webhook-for-new-mail)).

- Each endpoint from before the upgrade keeps its creator as the owner. An agent does not see such an endpoint
  of its sponsor.
- The sponsor gives such an endpoint to the agent with **Give to …** on the page of the agent under
  **Admin › Members**, or with `webhooks.update_endpoint` and `owner_id`.
- The sponsor of an agent, an owner and an admin now see, change and delete each endpoint that the agent owns.
  An API token or an OAuth app of that person needs the `account.keys` scope for this.
- The old Worker keeps working between the migration and the deploy. It does not read the column, and it
  refuses `owner_id` in a request.
- A rollback to a Worker from before this change works. Each POST stays the same. That Worker shows an
  endpoint only to its creator, so an agent does not see the endpoints that its sponsor created for it.

### Mail of an agent that waits for an approval

Migration `0052_mail_drafts.sql` adds the tables `mail_drafts` and `mail_draft_log`, and the column
`pending_draft_days` to `mail_settings`. The object of each mailbox also adds its draft tables at its next start.

When the outbound policy of an agent refuses a recipient of `mail.send`, the mail now waits for a person
([Agents](agents.md#mail-that-waits-for-an-approval)). The default policy does not change.

- **The result of `mail.send` changes for an agent.** Before, a refused recipient got the error
  `policy_denied`. Now the call is a success with `status: "pending_approval"`, and nothing is sent.
  A message that goes out has `status: "sent"`, with the same fields as before.
- A client that needs the error sets `on_policy_block` to `fail`. Then nothing changes for that client.
- A send of a person does not change. A send of an agent to allowed recipients does not change.
- The sponsor of an agent decides its drafts. An owner or an admin decides for a service account and in a
  team mailbox. They find the mail in **Activity** and in **Mail › Approvals**.
- A draft waits 7 days. Change the number in **Admin › Mail** (1 to 30).
- The old Worker keeps working between the migration and the deploy. It does not read the new tables, and
  its writes to `mail_settings` name their columns.
- A rollback to a Worker from before this change works, with these limits:
  - That Worker refuses a blocked send with `policy_denied` again.
  - The drafts that wait stay in the mailboxes. Nobody can decide them, and they do not expire, until the
    next deploy of this change.
  - That Worker checks the policy for each queued external delivery. So an approved message that is still
    in the outbox fails for a recipient outside the policy. Let the outbox empty before the rollback.
  - That Worker does not know the activity kind `mail_approval`. Its `chat.list_activity` removes such an
    item as old.
  - That Worker sends no `mail.draft.*` event. The subscriptions stay for the next upgrade.

### No default room in Chat

For a short time, the `main` branch had a default room in Chat. No release has that change.

Migration `0054_chat_settings.sql` added the table `chat_settings`, and migration `0055_drop_chat_settings.sql`
removes it. Both files stay in the release, because the upgrade refuses a release that does not know a migration
that the database has. An instance that never applied `0054` needs no steps.

### Session lifetime

A browser session now ends after 30 days without use. Before, it ended 30 days after the sign-in, also when
the person used it each day. Migration `0057_session_settings.sql` adds the table `session_settings`.

- The upgrade needs no steps. A session from before the upgrade keeps its end, and its next use moves the end.
- A person who uses Asterra does not sign in again each month. The device notifications of a browser continue
  as long as its session does.
- At the start, a session that somebody uses has no end. To make each person sign in again after a number
  of days, open **Admin › General**, select **Make each person sign in again after a number of days** in the
  **Sessions** card, enter the days (1 to 365), and save.
- A lower limit applies at once. Each session that is older than the limit ends, also your session.
- An earlier Worker ignores the table. With it, a session keeps the end that it has.
- The [identity README](../apps/dock/src/identity/README.md#session-lifetime) has the rules.

### Approval rule of a mailbox

Migration `0058_mail_send_approval.sql` adds the approval rule of a mailbox
([Agents](agents.md#the-approval-rule-of-a-mailbox)). It adds columns to `principals`, `mailbox_delegates`,
`team_mailbox_members` and `mail_drafts`, and no table. The object of each mailbox adds two columns to its
draft table at its next start.

- **Each agent and each service account now needs an approval for the mail from its own mailbox.** The
  rule is on for each account that exists, and for each new account. Before, such mail to a person of the
  organization went out at once. Now `mail.send` returns `status: "pending_approval"` for it.
- To let an agent send as before, a person who manages it changes the rule on the page of the agent
  (**Admin › Members**) or in the settings of its mailbox. The person turns the rule off, or adds the
  approved recipients. With the API, the person calls `directory.update_agent_mail_approval`.
- Do this for each agent that sends mail with no person in the loop, before or just after the deploy. If
  not, the mail of that agent waits in **Mail › Approvals** and expires after 7 days.
- A client that needs an error and no draft sets `on_policy_block` to `fail`.
- The mail of an agent from a team mailbox or from the mailbox of a person does not change. A member and
  a delegate have no rule until a person turns it on.
- The mail of a person does not change. The outbound policy of an agent does not change.
- The mail of Calendar (invitations and answers) does not wait. It follows only the outbound policy.
- `mail.cancel_pending_draft` now gives `not_found` to a person who did not write the draft. Before, a
  person got `forbidden`.
- The old Worker keeps working between the migration and the deploy. It names no new column in an INSERT,
  so each new row gets the defaults.
- A rollback to a Worker from before this change works, with these limits:
  - No rule applies. The mail of each agent goes out with only the policy check again.
  - That Worker reads each draft as a draft of the policy. So the sponsor of the agent decides a draft
    that the rule holds, and the owner of a mailbox or a member of a team mailbox cannot.
  - That Worker was not made for the draft of a person. Decide or cancel each draft of a person before
    the rollback.
  - No copy list applies.

### Erase time of a principal

Migration `0059_principal_erased_at.sql` adds the column `erased_at` to `principals`, and no table. Nothing writes
it yet: a later release erases the data of a deleted person or agent and sets it. An undelete refuses a person or
agent with `erased_at`.

- A rollback to a Worker from before this change works. That Worker ignores the column.
- That Worker does not know the column in [Start fresh from setup](#start-fresh-from-setup). The reset makes
  `principals` again without `erased_at`, but the record of migration `0059` stays. After you start fresh with
  that Worker, run this statement on the `directory` database before the next upgrade:
  `ALTER TABLE principals ADD COLUMN erased_at TEXT;`. If you do not, the new Worker fails on the directory.

### Offline mode of the Asterra app

Migration `0061_offline_settings.sql` adds the table `offline_settings` with one row. The setting is `"off"` by
default, so the upgrade changes nothing for a device. `/.well-known/asterra` now has the capability `offline`.

- To allow offline mode, open **Admin › General**, select **Let people use Asterra with no network in the Asterra
  app** in the **Offline mode** card, and save. Each person then turns it on for each device in
  **Settings › Account**. A browser never keeps a copy.
- The first release with offline mode lets the app open a workspace with no network. It shows the person and "Not
  available offline".
- The next release adds the saved data. With no network, the app shows the mail, the chat, the calendar, the
  Drive lists, the docs and the sheets that it saved. A saved doc or sheet is read-only. A change with no network
  shows "This needs a connection". The chat messages that wait stay in the chat outbox, as before.
- The saved data has these limits:
  - the inbox of 10 mailboxes at most, 30 days and 500 threads for each mailbox;
  - the last 100 messages of the 20 newest rooms;
  - the calendar from 4 weeks back to 12 weeks ahead;
  - 200 MB in total. A record older than 30 days goes. Then the oldest records go first.
- The saved data does not include attachments, the bytes of files, search results, the admin pages, AI answers
  or Meet.
- With offline mode on, a device keeps these items:
  - In the data folder of the app, the file `offline.json`: the state, the principal and the key of each
    workspace, and the end of the key. Only the user of the app can read the file on macOS and Linux.
  - In the webview storage of the workspace, a service worker and the files of the web app. They hold no content
    of a person and no credential.
  - In the IndexedDB database `asterra-offline`, the answer of `account.whoami`, the time of the last sync and the
    saved answers of the read operations. The key in `offline.json` encrypts them. The names of the records and
    their meta (the time, the size and the operation) are not encrypted, but they hold no ids and no content.
- A person who can read the files of the app can read the key, and then the saved copy. The app lock is a privacy
  screen, not encryption. It does not lock the files. Use the disk encryption of the device.
- The end of the key is the end of the session at the last sync: the idle limit of 30 days, or the absolute
  limit of the organization when it is first. `account.whoami` gives it as `session_ends_at`. The app deletes
  the key at that time. With a session limit of 1 day, a device that stays offline cannot read its copy after
  that day.
- When the server refuses a read with `forbidden` or `not_found`, the device deletes the saved answer. When a
  mailbox, a room or a calendar leaves the list of the person, the next sync deletes its saved data.
- **A session end on the server does not delete the copy on a device that stays offline.** This applies to a
  sign-out on a different device, a new password, an archive and a lower session limit. The device deletes the
  saved data at its first contact with the server. The core deletes the key at the end of the key.
- When you set `"off"`, each device deletes its copy at its next read of the setting. A device that stays offline
  keeps its copy until that read, or until the end of the key.
- The old Worker keeps working between the migration and the deploy. It ignores the table.
- Before a rollback to a Worker from before this change, set `"off"`, and wait until the devices read it. The web
  app of that Worker does not remove a service worker or a copy on a device.
- The [identity README](../apps/dock/src/identity/README.md#offline-setting) and the
  [app README](../apps/client/README.md#offline-mode) have the rules.

### Documents for everyone and public documents

Migration `0062_shared_drive_everyone_role.sql` adds the columns `everyone_role`,
`open_to_agents` and `open_to_service_accounts` to `shared_drives`, and no table. Each
drive object adds the table `general_access`. The upgrade opens nothing: each item and each shared drive stays as it
is until a person changes it.

- A manager of a shared drive, an owner or an admin can open the drive to everyone in the organization: open **Admin ›
  Shared drives** or **Members** of the drive, and set **General access** to **Everyone in the
  organization**, as Viewer, Commenter or Editor.
- The owner of an item, or a manager of its shared drive, can open the item to everyone in the organization in the
  share dialog. For a doc or a sheet, **Anyone with the link** makes it public.
- **Agents also have this access** and **Service accounts also have this access** open the same access to those
  accounts. The two are off at first, and only a person can set them.
- The Worker now has routes that need no credential: `GET /api/v1/public/docs/…` and `GET /api/v1/public/sheets/…`.
  They give only a public item, and each answer has `noindex` and `no-store`. They have a limit for each network
  address and for each drive, and each read writes the log line `public read`. If Cloudflare Access or a WAF rule
  protects the host, a visitor cannot read a public document until the rule lets these routes and the page through.
- Agents and service accounts cannot make a document public, and they cannot change a public document.
- A restore of a drive does not make a document public that somebody closed after the snapshot. It also does not
  bring back the public link of a document that is not in the live drive: make it public again. A rebuild takes the
  snapshot as it is.
- No setting turns off public links for the organization yet.
- The public items of an archived person stay public. Before you archive a person, close them or move them to a
  shared drive.
- A rollback to a Worker from before this change works. That Worker ignores the columns and the table, so only the
  members and the principals with a share have access, and no document is public. After the next upgrade, the
  settings apply again.
- That Worker does not know the columns in [Start fresh from setup](#start-fresh-from-setup). After you start fresh
  with that Worker, run these statements on the `directory` database before the next upgrade:

  ```sql
  ALTER TABLE shared_drives ADD COLUMN everyone_role TEXT;
  ALTER TABLE shared_drives ADD COLUMN open_to_agents INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE shared_drives ADD COLUMN open_to_service_accounts INTEGER NOT NULL DEFAULT 0;
  ```

### Shared mailboxes for everyone in the organization

Migration `0063_team_mailbox_everyone_scopes.sql` adds the columns `everyone_scopes`, `open_to_agents` and
`open_to_service_accounts` to `team_mailboxes`, and no table. The upgrade opens nothing: each shared mailbox stays for
its members until an owner or an admin opens it.

- Open the mailbox in **Admin › Shared mailboxes**, and set **General access** to **Everyone in the organization**.
  Then select **Read**, **Change** and **Send**. The mailbox shows in Mail for each person at once.
- **Send** lets each person send from the address of the mailbox with no approval. A member with an approval rule
  keeps the rule.
- **Agents also have this access** and **Service accounts also have this access** are off at first. These accounts can
  then read and change the mailbox. To let one send, add it as a member.
- In Chat, **General access** in the settings of a room replaces **Public** and **Private**, and saves at once. No room
  changes: a public room is open to everyone in the organization, and a private room is for its members only. The API
  keeps `kind: public` and `kind: private`.
- The old Worker keeps working between the migration and the deploy. It ignores the columns. After a rollback, only the
  members can use each mailbox.
- The [identity README](../apps/dock/src/identity/README.md#team-mailboxes) has the rules.

### Version history of docs and sheets

Migration `0064_version_settings.sql` adds the table `version_settings` with one row. Each doc and each sheet keeps
its older versions from its first change after the upgrade.

- **Deleted text stays longer.** Text that a person deletes from a doc or a sheet stays in the versions for 90 days, and each
  editor of the document can read it and restore it. Tell this to your people. The owner of a document can delete versions.
- Change the number of days in **Admin › General**, on the card **Version history**: 7 to 365 days, or **No time limit**. A
  lower number hides the older versions at once. Asterra deletes them in 7 days, and they do not come back.
- The time limit does not apply to a version with a name. Each editor can give a name, to at most 20 versions of a
  document. The owner can delete them.
- The first version of a document has no authors, because the server did not record them before the upgrade.
- The versions do not count in the size of a drive. They make a backup larger.
- **Do not go back to an older release** when you want to keep the versions. That release makes no versions, and its backup
  refuses a document with versions. It also deletes an image that a version uses, when the doc stopped to use that image
  less than 24 hours before.

### Turn services on or off

Migration `0065_service_settings.sql` adds the table `service_settings` with one row. Each service is on, so the
upgrade changes nothing.

An owner or an admin selects the services of the organization in **Admin › General**, on the card **Services**:
Mail, Calendar, Chat, Meet and Drive. Docs and Sheets are part of Drive. A change applies at once.

- A service that is off is not in the app. REST and MCP refuse its operations with `service_disabled`.
- **The data stays.** It shows again when you turn the service on. Backups have it too.
- **Mail that arrives while Mail is off does not come back.** Asterra rejects it, and the sender gets it back. If you
  use Asterra for mail, send the mail of your domain to a different server before you turn Mail off.
- Sign-in, invites, the members, the webhooks and the notifications do not need a service.
- A person who is in a call stays in it when you turn Meet off. The host can still remove participants and end the call.
- **The notice before a token of a service account ends is a mail.** While Mail is off, nobody gets it. Look at the ends of
  the tokens in **Admin › Members**.
- A calendar reminder that is due while Calendar is off does not come later. Scheduled chat messages wait, and go out in
  the first hour after Chat is on.
- While Drive is off, people cannot add a file to a chat message. They can still read the files of old messages.
- **Do not go back to an older release while a service is off.** That release ignores the table, so each service is on.

### Passkeys

Migration `0066_passkeys.sql` adds the tables `passkeys` and `passkey_challenges`. Migration `0067_passkey_kind.sql` adds
the column `kind`, so the lists show which passkeys are physical security keys. A passkey from before `0067` shows as a
passkey. The upgrade changes no sign-in: each person keeps the password and two-step verification.

- A person adds a passkey in **Settings › Security**, and then signs in with **Sign in with a passkey or
  security key**. That sign-in asks for no password and no code.
- With two-step verification on, a sign-in with the password asks for the passkey first. A link on the page gives
  the code from the authenticator app in place of it.
- A person changes the name of a passkey with **Rename** in **Settings › Security**.
- A person adds a physical security key with **Add security key**. The key must be a FIDO2 key with a PIN or a
  fingerprint reader. An older U2F key does not work.
- An owner or an admin sees the passkeys of a person in **Admin › Members**, under **Reset sign-in**, and can remove
  them. After an attack on an account, set a new password and remove each passkey that the person does not know.
- Migration `0069_sign_in_settings.sql` adds the table `sign_in_settings`. One network can start 60 passkey sign-ins in
  one minute. An owner or an admin changes the number in **Admin › General**, from 5 to 1,000. If the people of a large
  office get "Your network started too many passkey sign-ins", set a higher number. A sign-in with a password does not
  count. The deploy adds the Workers rate limit `PASSKEY_START_LIMIT`, and it makes no new resource in the account.
- **A passkey belongs to the host of the instance.** After a change of the host, each person signs in with the password and
  adds a new passkey.

### The commenter role

- Drive has the role **Commenter**, between Viewer and Editor. You can give it for an item, for a shared drive, and to
  everyone in the organization. A commenter reads a doc or a sheet and writes [comments](#comments-in-docs-and-sheets) in it.
- Migration `0070_commenter_role.sql` makes the tables `shared_drives`, `shared_drive_members` and
  `drive_share_requests` again, with the same rows. Each drive object does the same for its own tables at its first
  start. No role and no access changes.
- The scope `drive.comment` is new. A new agent and a new service account hold it. The upgrade gives it to no account
  and to no token that you have. An agent without it gets the viewer role from an access that is open to everyone as
  Commenter. Share the item with the agent, or make the agent a member, to give it the commenter role.
- Before a rollback to an earlier version, change each commenter to a viewer: the members of each shared drive, and the
  general access of each shared drive. The earlier version does not know the role, and it lets a commenter of a shared
  drive add, move and delete items.
- An operation that needs a token with every human scope refuses a token from before. Create a new token for it.

### Comments in docs and sheets

- A doc and a sheet have comment threads. In a sheet, a thread is about one cell. An owner, an editor and a commenter can read and write them. A viewer and a visitor of a public
  document cannot see them.
- The upgrade adds no D1 migration and no new resource in the account. Each document makes its tables with its first comment.
- The scope `drive.comment` lets a credential write comments. `drive.read` lets it read them.
- A backup has the threads. A restore sends no old notification.
- An earlier version does not know the tables of the comments, and its backup refuses a document that has them.

### Suggestions in docs

- A comment in a doc can suggest a new text. A commenter, an editor or an agent suggests, and an editor accepts or rejects.
- **An agent cannot accept a suggestion until you permit it.** An owner or an admin changes the default for all agents and service
  accounts in **Admin › General › Suggestions**. The page of each agent in **Admin › Members** has a value of its own: the
  default, on or off. The sponsor of an agent can change that value too. An agent cannot.
- The setting does not limit `docs.edit`: an agent with the editor role can still change the text. To make each change
  wait for a person, give the agent the commenter role.
- Migration `0071_comment_settings.sql` adds the table `comment_settings` and the column `accept_suggestions` of
  `principals`. A backup has the two. The upgrade makes no new resource in the account.
- An earlier version does not know these tables, and its backup refuses a doc that has comments.

### Agents keep their API tokens

People, agents and service accounts can all have API tokens. For a short time, the `main` branch removed the
API tokens of agents. No release has that change.

Migration `0053_revoke_agent_keys.sql` is now a no-op. Its first version revoked each live API token of an
agent. The file stays in the release, because the upgrade refuses a release that does not know a migration
that the database has.

An instance that never applied the first version needs no steps. Its agent tokens do not change.

An instance that applied the first version must do these steps after the upgrade. An example is an instance
that deployed from `main` in that time.

1. Create a new API token for each agent that needs one: on the page of the agent, or with
   `account.create_api_key`.
2. Give the new secret to each client and script of the agent.
3. Find each webhook endpoint that is `disabled` with the reason `credential_revoked`. Create it
   again, then delete the disabled endpoint. A disabled endpoint does not start again.
4. Let each agent schedule again each chat message that a revoked token scheduled.

A revoked token stays revoked. The no-op migration does not restore it.

Do not roll back such an instance to the Worker that removed the API tokens of agents. That Worker refuses
each API token of an agent, and it revokes a token that it refuses. A token that an agent uses in that time
stays revoked after the next upgrade. If a rollback to that Worker was necessary, create new API tokens for
the agents after the upgrade, as in the steps above. A rollback to a Worker from before that change is safe.

The web app and the documents now use one name, "API token", for people, agents and service accounts. No
client must change: the operations (`account.create_api_key` and the others), the `api_key` fields, the
`account.keys` scope and the `sdk_` prefix keep their names.

No new member gets an API token now. A token is a second step for a person, an agent and a service account:

- `directory.create_principal` gives no API token to a new agent, and its result has no `api_key` field. An
  app connects as the agent with OAuth, or the sponsor, an owner or an admin creates a token for the agent
  (`account.create_api_key`). A script that reads `api_key` from the result must create a token in a second
  call.
- `directory.create_service_account` gives no API token, as before. An owner or an admin creates a token on
  the page of the account, or with `account.create_api_key`.

### Recover a sign-in

- A person whose invite link expired asks an owner or an admin for a new link: **New invite link** under
  **Reset sign-in**.
- A person who forgot the password, or lost the phone with the authenticator app, asks an owner or an
  admin. Open the person under **Admin › Members**. **Reset sign-in** sets a new password or turns off
  two-step verification.
- A person who lost a security key or a device with a passkey removes it in **Settings › Security**. An owner or an
  admin can remove it under **Reset sign-in** too. A new password does not remove a passkey.
- Nobody else can reset the sign-in of the owner. The owner uses a session that still exists, a passkey, or a
  recovery token: an API token with every human scope that the owner created in **Settings › API tokens**. With it, call
  `account.set_password` or `account.disable_totp`. Setup creates no API token. Without a session, a
  passkey or a recovery token, the operator can only start fresh with `SETUP_TOKEN`, which deletes the directory.
- After 10 failed attempts, sign-in to that account stops for 15 minutes. API tokens and existing
  sessions still work.

`GET /healthz` checks Worker liveness without D1, authentication, or static assets.

### A security tool blocks the host as phishing

A security tool of a browser can block a new host as a phishing site. The host has a sign-in page and no
history, and that is also how a phishing site looks. An instance does these things, so that such a tool
can tell it from a phishing site:

- The sign-in page shows the host of the instance, also in the title of the tab.
- A path that is not a path of the app gets the status `404` and a "not found" page, not the sign-in page
  with the status `200`. A path under `/assets/` without a file is the exception: it gets the shell of the
  app with the status `200`.
- `GET /robots.txt` tells each crawler to stay out of the instance.

If a tool blocks your host, report the false positive to the vendor of the tool. Only the vendor can
remove the block.

### Dead letters

An inbound job that fails 5 times, or that cannot be read, goes to the queue
`soldock-mail-inbound-dlq`. The raw message stays in R2. Look at the queue in the dashboard
(**Storage & Databases › Queues**). The Worker logs each dead letter with the principal id.

A webhook job that cannot be read, or that fails 10 times in Asterra itself (for example while D1 is
down), goes to the queue `soldock-webhooks-dlq`. A job holds ids only, never mail, chat or file content or
secrets. A failed POST to the receiver does not go there: the endpoint records the failure, and it
stops after 5 failed events in a row. The log line `webhook endpoint disabled` gives the endpoint,
the host of the URL and the reason. The first deploy creates both webhook queues by name.

Migration `0013_webhook_endpoints.sql` adds endpoints and subscriptions for Mail, Chat and Drive.
The old tables stay, so the previous Worker can still write them. The same `WEBHOOKS` binding serves every event.
Chat rooms apply their object migration on their next start. No new Cloudflare resource or secret is required.

Migration `0014_mcp_events.sql` adds columns to the two tables and one small table for [MCP Events](agents.md#get-events-in-chatgpt-mcp-events).
It needs no new Cloudflare resource and no secret. A subscription of MCP Events uses the same queue.

Migration `0015_link_previews.sql` adds the cache of the link previews of Chat, and the budget of
fetches of each author. The previews need one new
queue, `soldock-chat-previews` (binding `CHAT_PREVIEWS`), which the next deploy creates by name. It has no
dead letter queue: a room sends a job again when no result came, and after 3 sends the links get no
preview. The fetch of a preview asks DNS over HTTPS at `cloudflare-dns.com`, a service of Cloudflare, to
check that each address of a host is public. It needs no secret.

Search in Chat adds one Durable Object class, `ChatSearchDO` (binding `CHAT_SEARCH`, migration tag `v5`
of `wrangler.jsonc`), which the next deploy creates. It needs no D1 migration, no other Cloudflare
resource and no secret. One object of the class holds the search index of the organization. Each chat
room applies its object migration at its next start, and then sends its messages to the index. So the
search in all rooms finds the old messages of a room after the first search of one of its members, or
after the next message in the room. A room with many old messages needs some minutes.
Do not deploy a Worker from before search again after this deploy. Such a Worker does not write the
search tables of a room that has them, so the messages of that time are not in a search later. This is
the rule of each object migration of a chat room: a room goes forward only.

Migration `0016_chat_webhook_filter.sql` adds the filter of a chat subscription. A signed webhook from before
this migration keeps the filter `all`, so it sends each message as before. A new subscription for an agent
without `filter` gets `addressed`: see
[Get a webhook for all joined chats](agents.md#get-a-webhook-for-all-joined-chats).

Migration `0021_chat_filter_explicit.sql` records if the creator of a chat subscription set the filter. A
row with `addressed` gets "set". Each other row gets "not set". At its next refresh without `filter`, a
subscription of MCP Events for an agent with "not set" changes from `all` to `addressed`. This includes an
agent that set `all` before this migration. Such an agent sends `filter: "all"` again to keep it.
The deploy applies the migration before the new Worker starts. A row that the previous Worker writes gets
"not set", also after a rollback. If a client set the filter in that time, it sends `filter` again.

Migration `0023_chat_filter_agent_default.sql` gives `addressed` to each chat subscription of MCP Events for
an agent with `all` and "not set". The deploy applies it, so such an agent gets only the messages for it from
the deploy, without a refresh. Without the migration, such a row keeps `all` until its end, 24 hours at most
after its last refresh. A row with "set", a subscription of a person and a signed webhook do not change. To give
`addressed` to a signed webhook of an agent from before 0016, delete the subscription. Then create it again.

The change includes an agent that set `all` before migration 0021 and did not refresh after it. Until its next
refresh with `filter: "all"`, such an agent gets only the messages for it. The events have no replay.
