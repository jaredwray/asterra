# Defense in Depth

Tracking against https://github.com/jaredwray/agentic/blob/main/skills/security/defense-in-depth/SKILL.md.

Profile: Node (pnpm), Rust · publishes to npm · public

## 1. Security docs
- [x] `SECURITY.md` present — contact info + "How this repository is secured" summary — PR #3
- [x] `DEFENSE_IN_DEPTH.md` present (this file) — PR #3

## 2. CODEOWNERS and cloud bootstrap
- [x] `.github/CODEOWNERS` covers `/.github/`, `/.vscode/`, `/.cursor/`, `/.devcontainer/`, `/.claude/`, `/.codex/`, `/scripts/` with owners the maintainer names — PR #6
- [x] Codespaces, Cursor Cloud Agents, and Claude Code on the web bootstrap Aikido Safe Chain via scripts/setup-cloud-environment.sh (--ci shims, frozen lockfile); Claude Code runs it from `.claude/hooks/session-start.sh` (web sessions only, install log on stderr, 600s timeout) and `.gitignore` keeps `.claude/settings.json` and `.claude/hooks/` tracked — PR #5
- [x] Codex cloud environments use Manual setup with `bash ./scripts/setup-cloud-environment.sh` as the setup and maintenance script (manual) — maintainer confirmed 2026-12-15
- [x] Claude Code on the web environments allow `malware-list.aikido.dev` (Custom network access plus the default package-manager list) (manual) — maintainer confirmed 2026-12-15
- [x] Dev Container `image` pinned by digest (`name:<tag>@sha256:<digest>`; not a floating tag) — PR #5

## 3. Dependencies (pnpm)
- [x] `packageManager: pnpm@11.3+` pinned in `package.json` — PR #7
- [x] 7-day cooldown: `minimumReleaseAge: 10080`, `minimumReleaseAgeStrict: true`, `minimumReleaseAgeIgnoreMissingTime: false`; no first-party `minimumReleaseAgeExclude` — PR #8
- [x] 7-day cooldown for cargo: `global-min-publish-age = "7 days"` in `.cargo/config.toml`; `rust-toolchain.toml` pins Cargo 1.100.1, the first release that obeys the key; CI never sets `CARGO_RESOLVER_INCOMPATIBLE_PUBLISH_AGE`
  - `--locked` does not check the age of a locked version. `tools/licenses/cargo-age.ts` checks the publish time of each crate in `Cargo.lock` in the sparse index of crates.io, and refuses a crate younger than 7 days. It runs first in the `core` job of `client.yaml`, before cargo builds a crate, in each build job of `preview-client.yaml` and `release-client.yaml` before its build, and in the `checks` job of `ci.yml`. Exceptions: `tools/licenses/cargo-cooldown.json`
  - One approved exception: `pin-project-lite` 0.2.19 (the only version that is not yanked) went into `Cargo.lock` 5 days after its publish. It was put in the lockfile first, so cargo kept the cooldown for each other crate. See `SECURITY.md`
- [x] `trustPolicy: no-downgrade`; no first-party `trustPolicyExclude` — PR #9
- [x] Lifecycle scripts blocked: `strictDepBuilds: true`, `dangerouslyAllowAllBuilds: false`, `allowBuilds: {}` baseline — PR #10
- [x] `blockExoticSubdeps: true` — PR #11
- [x] Lockfile committed; CI installs with `pnpm install --frozen-lockfile` — verified 2026-10-16
- [x] No `.github/dependabot.yml`; other dependency-update tools (if any) open PRs only — never auto-merge — verified 2026-10-16

## 4. GitHub Actions
- [x] `permissions: contents: read` (or `{}` + per-job grants) on every workflow — verified 2026-10-16
- [x] No `contents: write` except jobs whose purpose is mutating the repo (GitHub Release, Changesets version PR); generated output is a workflow artifact, never committed back from CI — verified 2026-12-16: only the draft job of `release-client.yaml` has `contents: write`. It makes a draft GitHub Release, gets no secret and does not check out the repository. `preview-client.yaml` makes no tag and no GitHub Release
- [x] Every action pinned to a full commit SHA (`npx actions-up`) — PR #13
- [x] Every job installs Socket Firewall (`SocketDev/action` SHA-pinned, `firewall-version` pinned); `pnpm install` / `npm install` run as `sfw pnpm install` / `sfw npm install` — PR #14
- [x] `.github/workflows/check-workflows.yaml` lints workflows with zizmor on every PR — PR #15
- [x] Workflow `name:` and job `name:` contain no spaces (kebab-case) so they can be set as required status checks — verified 2026-10-16
- [x] `persist-credentials: false` on checkouts that don't push — PR #16
- [x] No `pull_request_target` on workflows that run untrusted PR code — verified 2026-10-16
- [x] Artifact-publishing workflows disable `actions/setup-node` default caching (`package-manager-cache: false`) to prevent cache poisoning — verified 2026-12-14: each `actions/setup-node` step of `release.yaml`, `preview-client.yaml` and `release-client.yaml` sets it
- [x] `client.yaml` caches the cargo build directory. Only a run on `main` saves a cache, so a pull request cannot change one. `preview-client.yaml`, `release-client.yaml` and `release.yaml` use no cache — verified 2026-12-09
- [x] No npm tokens (or other registry credentials) in Actions secrets — repository side verified 2026-12-14: no workflow reads a registry token or sets registry auth, `stage-npm` uses OIDC, and no `.npmrc` is tracked. The maintainer confirmed the Actions secrets list on 2026-12-15

## 5. Publishing

The `release` environment item of the catalog does not apply: npm is the only registry, and the stage is its human gate. The `release` and `production` environments accept `main` and the tag pattern `v*`, because a published GitHub Release starts `release.yaml` on its tag. The tag ruleset of § 7 is active as of 2026-12-15 (`docs/self-hosting.md`, Workflow rules).

### npm
- [ ] OIDC trusted publishing configured **stage-only** on npmjs.com for the publish workflow — it can stage, never publish live (manual) — deferred: `asterra` is not on npm yet (checked 2026-12-15). npm can add a trusted publisher only after the first version exists. `docs/self-hosting.md` (GitHub setup, step 7) has the steps
- [x] `.github/workflows/release.yaml` packs then stages with `pnpm stage publish ./<file>.tgz --no-git-checks` — the `build` job makes the file with no publish rights, and the `stage-npm` job stages it with no checkout and no install
- [ ] Maintainer promotes staged versions with 2FA (manual)
- [ ] Drydock connected — staged releases reviewed before promotion (manual)
- [ ] No direct publish rights: package requires 2FA and disallows tokens (manual)
- [x] `package.json` `repository.url` accurate so provenance maps to this repo — verified 2026-12-14 (`tools/cli/package.json`)

## 6. Security tooling
- [x] Aikido runs on every build — verified 2026-10-16 on pull requests (`Aikido Security: check code`). A direct push to `main` is blocked (§ 7)
- [x] Aikido release gate: every publish job in the release workflow `needs:` a passing `scan-release` — `stage-npm` and `deploy-website` of `release.yaml` need `aikido-gate`. In `release-client.yaml`, `desktop`, `android`, `ios` and `publish` need its `aikido-gate`, and `draft`, `android-store` and `ios-store` need `publish`. `preview-client.yaml` has no gate: a preview build is not a release. The gate fails until the maintainer adds the secret `AIKIDO_CLIENT_API_KEY` to the `release` environment (manual)
- [x] Socket reviews every PR that changes dependencies — verified 2026-10-16 (`Socket Security: Pull Request Alerts`). A direct push to `main` is blocked (§ 7)

## 7. Repository lockdown
- [x] Phishing-resistant 2FA (passkeys / hardware keys) on the GitHub and npm accounts (manual) — maintainer confirmed 2026-12-15
- [x] Recovery codes stored offline in a password manager (manual) — maintainer confirmed 2026-12-15
- [x] `lockdown-repo.sh` applied by a repo admin (never committed to this repo); `--check` with `--required-checks` and `--allowed-actions` passes (PRs required on the default branch, merges blocked unless required status checks pass, tag ruleset, immutable releases, fork-PR approval (public repos), read-only workflow tokens, Actions allowlist, secret scanning, Dependabot disabled, private vulnerability reporting (public repos)) — applied 2026-12-15 with `--required-checks "verify,e2e,website-e2e,zizmor"` and `--allowed-actions "pnpm/*"`
