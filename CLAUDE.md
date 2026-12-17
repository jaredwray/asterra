@AGENTS.md

# Asterra: guide for agents (and humans)

Asterra is an open-source Google Workspace replacement (Mail, Calendar, Meet, Chat, Drive, Docs, Sheets, Slides)
that runs **only on Cloudflare**, is served from **one hostname**, and treats **AI agents as
first-class users** through a full MCP endpoint. Read [`README.md`](README.md) for the big
picture.

## Before you do anything

1. Read the GitHub issue or request for the change.
2. Read the README of each module you will touch.
3. Repo conventions for the [agentic](https://github.com/jaredwray/agentic) skills (issue tracker,
   labels, changelog, default branch, package manager) are recorded in
   [`AGENTS.md` › Agentic conventions](AGENTS.md#agentic-conventions).

## Golden rules

- **Cloudflare-only runtime, one origin.** No external runtime services. Every user-facing path is
  served by `apps/dock` on the dock host. The public website (`apps/website`) is not part of the product. It has
  its own Worker and its own host. The shell of the Asterra app (`apps/client/shell`) is the one user-facing
  surface that the dock does not serve: the app bundles it. Each workspace view in the app is the dock origin.
- **Parity.** Every capability is an operation in `packages/contracts`, exposed through REST *and*
  MCP and used by the UI. Never build a UI-only path.
- **Humans and agents are both principals.** Test authorization for humans, agents and delegated tokens. Agents
  cannot change their own policy.
- **Partition by owner.** State lives in the owning Durable Object. Cross-object effects go
  through the outbox and must be idempotent.
- **Grow in layers.** Build the smallest version that works end to end, then add to it. List new
  persistent state in the module README's data inventory. A new table in a Durable Object or in D1 needs
  a rule in the backup rules of its class (`*_BACKUP_TABLES`, see `apps/dock/src/archive/README.md`).
- **Permissive licenses only.** `pnpm licenses:check` enforces it.
- **No Cloudflare credentials in sessions.** Deploys and live tests run in GitHub Actions
  environments, on `main` only. A release also runs on its tag `v<version>` ([workflow rules](docs/self-hosting.md#workflow-rules)). Pull requests test locally: workerd tests, plus e2e against the built Worker in `wrangler dev`.
  The live run of the Meet tests is the only exception. A person starts it on their machine, with their own Realtime
  values ([`e2e/README.md`](e2e/README.md#run-the-tests)). No session starts it.
- **External content is untrusted.** Mark it as such in API and MCP output, and never serve user
  content as active content on the origin.
- **Design changes update the READMEs.** If you change the design, update the README of each affected
  module in the same PR.

## Commands

```sh
pnpm install            # Node >= 22.18 (CI uses 24), pnpm 12 (pinned in package.json)
pnpm verify             # lint + types + typecheck + test + budgets + release bundle and deploy dry runs + license check (what CI runs)
pnpm lint:fix           # Biome format + lint fixes
pnpm test               # Vitest (all projects)
cargo test -p asterra-client-core --locked   # the pure Rust logic of the Asterra app (apps/client)
```

The Asterra app has the only Rust code. Read [`docs/development.md`](docs/development.md#the-asterra-app) for its toolchain.

## Repository map

| Path | What |
| --- | --- |
| `apps/dock/` | The Worker: the whole backend (one deployable). Domain modules live in `src/<domain>/`. |
| `apps/web/` | The SPA (React + Vite), served by `dock` as static assets |
| `apps/client/` | The Asterra app for desktop, iOS and Android (Tauri 2): saved workspaces, app lock, native notifications, device sync. Phase 1 is built. Phases 4 and 5 of offline mode (the app opens with no network, saved mail, chat and calendar) are built. The Tauri crate builds only in CI |
| `apps/website/` | The public website (Next.js on a Worker of its own): home page, docs, changelog and newsletter |
| `packages/contracts/` | The operation registry: schemas, scopes, errors, events |
| `packages/ui/`, `packages/sdk/` | Design system and public client |
| `tools/licenses/`, `tools/budgets/` | License policy check, Worker bundle and startup budgets |
| `tools/seed/` | `pnpm seed`: sample data for a local Asterra instance (a made-up organization) |
| `tools/cli/`, `tools/load/` | `asterra` operator CLI (install, upgrade, backup and restore) and load scenarios |
| `fixtures/`, `e2e/` | Test corpora (with license notes) and Playwright end-to-end tests |
| `docs/` | User, admin, self-hosting, agent and security docs |

Some of these directories do not exist yet. Their README has the status **planned**.

## Conventions

- **TypeScript:** strict, with `erasableSyntaxOnly`. No enums and no namespaces. Use `.ts` import
  extensions in `tools/`. Biome formats with tabs, double quotes and a 120-column width.
- **Tests:** Vitest. Use `@cloudflare/vitest-plugin` for anything touching bindings or
  Durable Objects. Write the acceptance criteria as tests first.
- **Commits:** conventional commits, for example `feat(mail): inbound pipeline`.
  One change per PR, using the PR template.
- **Branches:** `<type>/<slug>` (for example `feat/inbound-pipeline`), unless the session assigns a branch.
- **Never merge your own PR.** The maintainer merges.
