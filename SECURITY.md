# Security Policy

We take security seriously and work to keep this project up to date. If you discover a security vulnerability, report it in public and email the maintainer. Security work on this project stays transparent.

## Reporting a vulnerability

Do both:

1. **Open a public GitHub issue** on this repository. Put `[SECURITY]` in the title and include the details below. The issue is the public record.
2. **Email** the same report to me@jaredwray.com with `[SECURITY]` in the subject line, and include the link to the issue you opened.

When reporting, please include as much of the following as you can:

- A description of the vulnerability and its impact.
- Steps to reproduce, or a proof-of-concept.
- The affected version(s) and platform.
- Any suggested remediation, if you have one.

We will acknowledge receipt on the issue and by email, fix it in public, and credit you on the issue once a fix is published unless you ask to remain anonymous.

## How this repository is secured

This repository follows the [defense-in-depth](https://github.com/jaredwray/agentic/blob/main/skills/security/defense-in-depth/SKILL.md)
hardening checklist; progress is tracked in [DEFENSE_IN_DEPTH.md](./DEFENSE_IN_DEPTH.md). Measures currently in place:

- Each change to `main` lands through a pull request. A direct push is blocked. A merge needs the checks `verify`, `e2e`, `website-e2e`, and `zizmor`.
- Only a repository admin can create a tag. A published GitHub Release is immutable.
- A workflow from an outside collaborator needs maintainer approval. Only an allowlisted action can run. The default workflow token can only read.
- Secret scanning and push protection are on. Dependabot alerts are off. Private vulnerability reports are on.
- Codespaces, Cursor Cloud Agents and Claude Code on the web install through Aikido Safe Chain; package-manager shims must not be bypassed.
- The Codespaces Dev Container image is pinned by digest (`name:<tag>@sha256:<digest>`), not a floating tag.
- Dependencies install through pnpm 12 with a 7-day cooldown on new versions, blocked lifecycle scripts except reviewed packages, `trustPolicy: no-downgrade`, and registry-only transitive dependencies. CI installs from the committed lockfile with `--frozen-lockfile`.
- Rust crates for `apps/client` install through cargo with the same 7-day cooldown (`registry.global-min-publish-age` in `.cargo/config.toml`, Cargo 1.100 or later, pinned in `rust-toolchain.toml`). CI builds from the committed `Cargo.lock` with `--locked`. `--locked` does not check the age of a locked version, so `tools/licenses/cargo-age.ts` refuses each crate in `Cargo.lock` that is younger than 7 days. CI and each release build run it before cargo builds a crate. Only the maintainer adds an exception, in `tools/licenses/cargo-cooldown.json`.
  - One exception: `pin-project-lite` 0.2.19 entered `Cargo.lock` on 2026-12-07, 5 days after its publish. crates.io yanked 0.2.8 to 0.2.18, and `tokio`, `reqwest` and `tauri` need 0.2.11 or later. The maintainer approved the exception. Cargo kept the cooldown for each other crate. The exception ends on 2026-12-09, when 0.2.19 is 7 days old.
- CI has read-only access to the repository contents, and no workflow commits back to the repository. Only the zizmor job also has `security-events: write`, to send its results to code scanning. Each action is pinned to a full commit SHA. Socket Firewall (`sfw`) wraps `pnpm install`, with no dependency cache. Checkouts do not keep the token. zizmor examines the workflows on every pull request, and a finding fails the check.
- The release workflow can stage a version of the npm package `asterra`, and it cannot publish one. The release scan of Aikido and the tests must pass before a job stages the package or deploys the website. The job that stages has no checkout and no install: it sends a package file from a job with no publish rights, through npm trusted publishing (OIDC), with provenance. Only a published GitHub Release and a manual run of `main` start the workflow, and no job of it can write to the repository. The production website deploys with a Cloudflare token of its own environment.
- Socket reviews every pull request that changes dependencies, and Aikido scans every pull request.
