# Development

> Status: **first draft**.

Read [`CLAUDE.md`](../CLAUDE.md) first. These steps run the whole product on your computer, with no
Cloudflare account: `wrangler dev` simulates D1, R2, Queues, Durable Objects and the Email Service
binding.

## Run the product locally

```sh
pnpm install
pnpm build                                   # the SPA, into apps/web/dist
pnpm --filter @asterra/dock migrate:local    # the D1 migrations, into the local database
pnpm --filter @asterra/dock dev --var SETUP_TOKEN:local-setup-token-0123456789abcdef --var ENCRYPTION_KEY:local-encryption-key-0123456789abcdef   # http://localhost:8787
```

Run `pnpm build` again after you pull or change `apps/web` or `packages/contracts`. Otherwise
`wrangler dev` serves an old SPA, and the page can say "This page and the server are different versions".

Pass the setup token with `--var`, not in `.dev.vars`: `wrangler types` reads `.dev.vars`, and
`pnpm types:check` then fails. The token must have at least 32 characters, or setup stays off.

Pass `ENCRYPTION_KEY` in the same way. The Worker saves no secret without it: a token in Admin, a webhook, or
a setup of two-step verification fails with an error that names `ENCRYPTION_KEY`. It must have at least 32
characters. Use the same value for each run, or the secrets in the local database do not open.

Open http://localhost:8787. The setup page shows, because the local directory has no owner. Enter
the token, then enter an email domain and create the owner. For the examples below, use `example.com`.
Setup saves the domain in D1. Use **Admin › Email domains** to manage domains later.
Enter a password of at least 12 characters. The page signs you in and offers two-step verification,
which you can skip. Setup creates no API token: create tokens in **Settings › API tokens**.

To create the owner without a browser:

```sh
curl -X POST http://localhost:8787/auth/setup \
  -H "authorization: Bearer local-setup-token-0123456789abcdef" -H "content-type: application/json" \
  -d '{"mail_domain":"example.com","display_name":"Local Owner","address":"owner@example.com","password":"local owner password"}'
```

Then open http://localhost:8787 and sign in with `owner@example.com` and the password. While the
`SETUP_TOKEN` var is set, the setup page shows first: select **Continue with the existing accounts**.

For the SPA with hot reload, run `pnpm --filter @asterra/web dev` as well, and open the Vite URL.
It sends `/api`, `/auth` and `/mcp` to `wrangler dev`.

## Sample data

`pnpm seed` fills an empty local Asterra instance with a made-up organization: people, agents, a shared
mailbox, mail, chat rooms and drive items. Use it for demonstrations and screenshots.

```sh
SETUP_TOKEN=local-setup-token-0123456789abcdef pnpm seed    # the same token as the Worker
```

Run it in a second terminal, while `wrangler dev` runs and before you create an owner. It does the
setup, and then it prints the address and the password of each person. It stops if an owner exists.
[`tools/seed`](../tools/seed/README.md) has the details.

## Inject inbound mail

`wrangler dev` runs the `email()` handler for a raw message that you post to
`/cdn-cgi/local/email`:

```sh
cat > /tmp/hello.eml <<'MAIL'
From: Bob <bob@example.org>
To: owner@example.com
Subject: Hello from outside
Message-ID: <hello-1@example.org>
Content-Type: text/plain; charset=utf-8

Hi there.
MAIL
curl -X POST "http://localhost:8787/cdn-cgi/local/email?from=bob@example.org&to=owner@example.com" \
  --data-binary @/tmp/hello.eml
```

The message goes through the real pipeline: the handler, R2, the queue and the mailbox. It shows in
the inbox after the queue batch timeout (2 seconds).

Local mail to external addresses goes to the local Email Service simulation. Nothing leaves your
computer.

## Run the website locally

The public website is a different app: [`apps/website`](../apps/website/README.md). It needs no Cloudflare account.

```sh
pnpm --filter @asterra/website build:worker
pnpm --filter @asterra/website migrate:local
pnpm --filter @asterra/website preview --var CRON_SECRET:local-cron-secret-0123456789abcdef
```

Open http://localhost:8788. The confirmation mail of the newsletter goes to a file under
`apps/website/.wrangler/tmp/email/`.

## The Asterra app

The app ([`apps/client`](../apps/client/README.md)) has a web shell and a Rust core.

```sh
pnpm client:build                               # the shell, into apps/client/shell/dist
pnpm --filter @asterra/client test              # the shell tests (jsdom)
cargo test -p asterra-client-core --locked      # the pure logic of the core
cargo fmt --check
```

- `rust-toolchain.toml` pins Rust 1.100.1. rustup installs it at the first cargo command.
- `.cargo/config.toml` keeps a strict 7-day cooldown for new crates, as pnpm has. Do not set
  `CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE`, and do not work around the cooldown.
- Cargo has no Safe Chain shim. Use `--locked` for each cargo command, so cargo uses only `Cargo.lock`.
- `pnpm cargo:age` refuses a crate in `Cargo.lock` that is younger than 7 days. `--locked` does not check this.
- The Tauri crate (`asterra-client`) needs the WebView libraries of each platform. CI builds it
  (`.github/workflows/client.yaml`). To run the app on your computer, install the
  [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/), then run `pnpm --filter @asterra/client tauri dev`.
- `pnpm licenses:check` runs `cargo metadata --locked` for the crate licenses. Without cargo, it shows a
  warning on your computer, and it fails in CI.

## Tests

```sh
pnpm test        # every project: contracts, tools, dock (workerd), spike
pnpm verify      # what CI runs
```

CI runs the steps of `pnpm verify` in jobs that run at the same time (`.github/workflows/ci.yml`): `checks` has
each step but the tests, and `test-1` to `test-3` each run one part of the tests (`pnpm test --shard=<n>/3`).
The `verify` check passes only when each of these jobs passes.

The dock tests run in workerd with the bindings from `apps/dock/wrangler.jsonc` and the D1 migrations.
Each test starts with an empty directory and no saved domains.
The account helpers save the test domains through setup and the admin API. `test/helpers.ts` has helpers to inject mail through the real `email()` handler, to run
the queue consumer, and to drain the outbox of a mailbox.
