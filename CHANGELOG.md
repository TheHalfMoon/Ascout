# Changelog

Ascout follows [Semantic Versioning](https://semver.org) for 0.x releases: a minor version may
break compatibility, and each breaking change is listed under **Breaking**.

## Unreleased (Post-0.5.0 Roadmap)

See [`docs/POST_RELEASE_ROADMAP.md`](docs/POST_RELEASE_ROADMAP.md).

## 0.5.0 (Pre-Release Candidate — Founder-Reserved Distribution Gate)

Prepared across Waves 1–5 (`PRs #813–#817`, following the `0.4.0` baseline PR `#812`; not published to npm and not tagged/published as a GitHub Release pending founder-reserved release/signing authorization; `"private": true` retained). AI reviews across every commit follow Constitution Amendment A09 + Open-Code-Review (`ocr`) rules and are explicitly labeled as non-human AI reviews. Changes since `0.4.0`:

- **Cryptographic provenance, 24-predicate claim verifier & expanded static/SBOM engines (Wave 1, PR #813):**
  - Added DSSE / in-toto v1 / SLSA v1 / Sigstore-compatible attestation signing and verification (`src/evidence/provenance.ts`, `ascout evidence attest` / `verify-attestation`, ephemeral vs pinned-key vs org-key vs Sigstore trust tiers, and manifest integration).
  - Expanded `ascout verify` from 15 to 24 `CLAIM_PREDICATE_KINDS` (adding `files_created`, `files_deleted`, `dependency_installed`, `security_findings_absent`, `benchmark_passed`, `browser_verified`, `app_installed`, `git_commit_verified`, `ci_workflow_passed`) with 6 explicit classifications (`VERIFIED`, `REFUTED`, `INSUFFICIENT_EVIDENCE`, `INVALID_EVIDENCE`, `STALE_EVIDENCE`, `UNSUPPORTED_CLAIM`).
  - Expanded deterministic review (`REV013–REV018`: tautological/empty assertions, skipped tests, production stubs, suppression pragmas, hardcoded/fabricated metrics, Unicode bidi/zero-width spoofing) and security (`SEC021–SEC023`: Unicode trojan-source, GitHub Actions/Dockerfile hygiene, offline OSV/lockfile checks), plus `--max-files` & `--shard k/N` security scanning, CycloneDX 1.5 SBOM (`src/assurance/security/sbom.ts`), and local SPDX license auditing.
- **Universal agent/CI scaffolding, read-only MCP & Windows Edge sandbox E2E (Wave 2, PR #814):**
  - Added non-destructive `ascout init --agent <claude|codex|cursor|gemini|opencode|antigravity|all> --hooks --ci` scaffolding (`src/integrations/scaffold.ts`) generating portable `npx --no-install ascout mcp` configs, `.githooks/*`, and `.github/workflows/ascout-verify.yml`.
  - Expanded `ascout mcp` from 8 to 10 read-only tools adding `ascout_sbom` and `ascout_capabilities` (both `assurance: "NONE"`).
  - Hardened Windows sandboxed browser binary resolution (Edge + Chromium Playwright detection) and E2E coverage.
- **Ascout Studio UI & read-only API expansion (Wave 3, PR #815):**
  - Added `attested_count` / `provenance_tier` on `GET /api/overview`, `GET /api/sbom`, `GET /api/capabilities`, and CSRF-guarded read-only (`record: false`) `POST /api/verify`.
  - Upgraded Studio SPA (`src/serve/studio-ui.ts`) with theme toggle, tab navigation, KPI strip + copy actions, clickable severity filters, DSSE/CAS badges, `#sbom-card`, `#claims-card` Claim Verifier workbench, and `#capabilities-card` with CSP `style-src 'self'` compliance verified in live headless Edge E2E.
- **`AscoutBench` v0.5 & local tool comparison v2 (Wave 4, PR #816):**
  - Expanded offline `AscoutBench` (`src/benchmark/suite.ts`) to 95 seeded cases / 36 labeled holdouts across all 5 tracks (`precision=1`, `recall=1`, `tpr=1`, `f1=1`, `fpr=0`, `fnr=0`), added `tpr`, unrounded `f1`, heap/CPU/scratch-disk telemetry, and 160-file 2-shard multi-language scalability determinism verification.
  - Upgraded `benchmarks/compare-local-tools.mjs` (`schema_version: 2`) comparing `ascout security`, `ascout review`, `ascout verify`, `tsc`, `npm audit`, `ocr`, `gitleaks`, and `graft` across a multi-language fixture.
- **`0.5.0` release qualification & completion packet (Wave 5, PR #817):**
  - Expanded `.github/scripts/rc-qualify.mjs` from 19 to 24 checks covering `--max-files`/`--shard`, `REV013`, extended `verify`, `init --agent claude --hooks --ci`, and 10-tool `mcp` (`ascout_sbom`, `ascout_capabilities`), plus retained `0.5.0` tarball/SBOM/license/`0.4.0 -> 0.5.0` upgrade artifacts.

## 0.4.0 (Pre-Release Candidate — Founder-Reserved Distribution Gate)

Prepared under Amendment A10 across PRs `#795–#811` and the `0.4.0` release-preparation PR (not published to npm and not tagged/published as a GitHub Release pending founder-reserved release/signing authorization; `"private": true` retained). AI reviews across every commit follow Amendment A09 and are explicitly labeled as non-human AI reviews. Changes since `0.3.2`:

- **Self-assurance & Windows performance (Wave 1, PR #809):** Resolved all 6 pre-existing `SEC001` Python sidecar findings on Ascout itself (`0` self-audit findings), hardened CAS `.ascout/` directory/file containment, and optimized Windows `readTreeDigestV1` and tree walking (~2.03x faster `readTreeDigestV1`, ~2.47x faster `ascout security`).
- **3-OS native sandbox qualification (PR #796–#799, Wave 2 PR #810):** Integrated native T1 containment runners across Linux (`bwrap`), macOS (`sandbox-exec`), and Windows (PowerShell AppContainer) under `check --sandbox` / `test --sandbox` (`docs/SANDBOX_QUALIFICATION.md`), preserving honest per-OS containment boundaries and host-control guards for unsupported reparse-point edge cases inside Windows AppContainer.
- **Expanded deterministic security & review (PR #800–#801, Wave 2 PR #810):**
  - Expanded security audit from `SEC001–SEC014` to `SEC001–SEC020` (path traversal, SSRF, JWT bypass / wildcard CORS with credentials, insecure cookies/defaults, weak password hashing, ReDoS / destructive `rmSync`), added Rust `.rs` + `Cargo.toml`/`Cargo.lock` recon/rules, and exempted Python non-security `hashlib.md5(..., usedforsecurity=False)`.
  - Expanded deterministic review from `REV001–REV008` to `REV001–REV012`, adding `stripRustCommentsAndStringsV2` and Rust rules (`REV003`, `REV009`, `REV012`).
- **Evidence, Test, Browser, Runtime, Claim Verify & Release Gate (PR #798, #802–#805, Wave 2 PR #810):**
  - Content-addressed `.ascout/objects/sha256/` + hash-chained manifests (`ascout evidence`, `ascout report`).
  - Budgeted test profiles (`quick`/`standard`/`deep`/`release`), live Playwright `ascout browser`, loopback-only `ascout runtime`.
  - Expanded `ascout verify` to all 15 `CLAIM_PREDICATE_KINDS` with narrow-evidence guards, `expected_head_sha`/`expected_platform`/`expected_node_major`, environment reporting, and A09 fail-closed / redaction hardening.
  - Scoreless residual-risk `ascout release` gate across required and optional domains.
- **Ascout Studio, MCP & AscoutBench v0.4 (PR #806–#808, Wave 3 PR #811):**
  - Added loopback-only `ascout serve` Studio UI with `GET /api/findings`, `GET /api/evidence/<id>/artifact/<sha256>` (MIME allowlist + `attachment` disposition for active types), `"review"` execution action, KPI strip, filterable Findings card, and conditional PNG preview.
  - Expanded `ascout mcp` to 8 read-only tools (`ascout_review`, `ascout_security`, `ascout_doctor`, `ascout_test_plan`, `ascout_policy`, `ascout_last_check`, `ascout_evidence`, `ascout_release`).
  - Expanded offline `AscoutBench` to 61 seeded cases / 16 labeled holdouts across 5 tracks with `fpr`, `fnr`, `holdout_total`, `holdout_passed`, `resource_usage`, and added `benchmarks/compare-local-tools.mjs` plus [`docs/QUICKSTART.md`](docs/QUICKSTART.md), [`docs/AGENT_INTEGRATION.md`](docs/AGENT_INTEGRATION.md), [`docs/DOGFOODING_QUALIFICATION.md`](docs/DOGFOODING_QUALIFICATION.md), and [`docs/WINDOWS_PERFORMANCE.md`](docs/WINDOWS_PERFORMANCE.md).

## 0.3.2 (2026-11-16)

Published on GitHub Releases on the founder's explicit authorization of this exact candidate; not on
npm. Tag `v0.3.2` at `c6a75e7`; tarball SHA-256
`f73676ea1bc460c062a025291f416056b2e6f2e09139cfdf922fa3f636620af6`, with a build-provenance
attestation. No human reviewed the release. Nothing here breaks compatibility. No T1 containment is claimed: the FD-4 runners are research only and
no command uses them. Changes on `main` since `v0.3.1`:

- The browser adapter (`dist/browser/playwright-adapter.js`) no longer fails to import from an installed
  package. It loads Playwright, a development dependency, only when available, and says the browser engine is
  missing when a browser is actually driven.
- The PR publish workflow and the App-mode and AI-review templates skip a collect run that was cancelled
  (superseded by a newer push). Such a run leaves no evidence, and publishing then failed on a missing artifact.
  Nothing is posted either way.
- `ascout test` and `ascout pr-evidence` accept `--clean-env [--pass-env NAME]...` like `check`: the repository's
  tasks run without inheriting the caller's environment. Opt-in, per invocation, and the containment tier stays T0.
- `ascout mcp` supports MCP protocol `2025-11-25` and offers it by default. In a `2025-11-25` session, tool
  arguments (Ascout's tools take none) are refused as a tool execution error the model can read (SEP-1303), not a
  protocol error; earlier protocol versions keep the protocol error. The six read-only tools are unchanged, and
  E11b (code execution) stays deferred.
- FD-4 T1-FS and T1-NET research on Windows: an AppContainer runner
  (`src/assurance/containment/windows-appcontainer-sandbox.ts`), driven from Windows PowerShell 5.1 so no
  native binary ships. Windows CI requires the native capability probes to show the filesystem and
  loopback denied, and all four denied with an allowlisted environment. Research evidence only: no
  command uses it, and the containment tier stays T0.
- FD-4 T1-FS and T1-NET research on macOS: a `sandbox-exec` profile runner
  (`src/assurance/containment/macos-fs-sandbox.ts`).
  - It denies direct writes outside the workspace, reads of user-data trees, starting other programs,
    system-service lookups, and loading foreign code.
  - macOS CI requires the native probes to show the filesystem denied, all four denied with the
    network denied and an allowlisted environment, and starting another program denied.
  - Research evidence only: no command uses it, system files stay readable, and the containment tier
    stays T0.
- FD-4 phase T1-NET research on Linux: the bubblewrap runner's `network: "none"` option gives a task an
  empty network namespace. With it, the filesystem sandbox and an allowlisted environment, Linux CI
  requires all four native capability probes DENIED. Research evidence only: no command uses it, and
  the containment tier stays T0.
- FD-4 phase T1-FS research on Linux: a bubblewrap filesystem sandbox
  (`src/assurance/containment/linux-fs-sandbox.ts`). Linux CI runs the native capability probes inside
  it and requires reading and writing a sibling path outside the workspace to be DENIED. No command
  uses it yet; the
  containment tier stays T0, and a Linux T1-FS claim still needs an independent human security review.
- `check --clean-env [--pass-env NAME]...` (FD-4 phase T1-ENV): tasks no longer inherit the caller's
  environment, only an allowlist plus named variables and `CI=1`. This keeps secrets from tools that
  log or upload their environment. It is not protection from hostile code, which can still read
  Ascout's own environment from the operating system and credential files under the home folder.
  Per invocation only, never from repository configuration. The tier stays T0. (`test` and
  `pr-evidence` accept it too; see above.)

## 0.3.1 (2026-11-14)

Released on GitHub only, not on npm: https://github.com/TheHalfMoon/Ascout/releases/tag/v0.3.1. Tarball SHA-256 `67b6273bd8c0dc5296aa7279f5e71cf31140c9aeb8e88ce1d2694a3f540cfea1`, with a
build-provenance attestation. Nothing here breaks compatibility. Every AI review path is off by
default, advisory only, and never counts as human review. Changes since `v0.3.0`:

- FD-4 research: native capability probes (`src/assurance/containment/capability-probes.ts`) run in CI
  on Linux, macOS and Windows. They prove that under T0, code Ascout runs can read and write outside
  its workspace, reach loopback, and see environment secrets. The containment tier stays T0, and there
  is no T1 claim. See `specs/017-unified-assurance/FD4_T1_ISOLATION_RESEARCH.md`.
- `check` with Jest: a narrowed Jest pass that selects no test (for example, when only a release
  script changed) now widens to one full pass, instead of exiting 2 with an integrity error. The
  narrowed pass runs with `--passWithNoTests`; the full pass never does, so a project with no test
  at all still fails. This fixes the known limitation in the v0.3.0 release notes.
- `check`: when a narrowed pass selects no test and no full pass is called for (for example, only a
  `.d.ts` file changed), the task stays ERROR, and its reason now says that, instead of claiming the
  runner left no evidence.
- `pr-publish`: `ASCOUT_PUBLISH_MODE=app` requires GitHub App mode, so missing App secrets fail
  instead of falling back to the workflow token; `token` requires the workflow token and no App
  secrets. The App-mode template sets `app`, and the workflow lint requires it wherever the App
  secrets are passed. Unset keeps the previous behaviour.
- `pr-evidence --pr-head` accepts a 64-hex commit ID, so the collect workflow works in SHA-256
  repositories; the bundle validator and the publisher already accepted one.
- `ascout --help` (also `-h`, `help`) prints usage on stdout, and `ascout --version` prints the
  version; both exit 0, and only as the sole argument.
- `init` refuses a repository subdirectory (exit 2), where `check` would never read the config,
  and says what it changed instead of always claiming it created the config.
- Installing Ascout no longer downloads `playwright` and `playwright-core`: no shipped entry point
  loads them, so `playwright` is now a development dependency. It returns when a browser engine ships.
- Fingerprinting the working tree hashes every touched file in one `git hash-object` process per
  observation instead of one per file, keeping the per-file time budget (salvaged from #614).
- `init` refuses to run inside a `.git` directory, and updates `.gitignore` without reading or
  writing through a link swapped in after its check (descriptor read with exact file identity, then
  write and rename).
- Delegated review (E10d): `ascout review --export-task <path>` writes the review task for your own AI
  agent, and `ascout review --ingest <findings.json>` checks the findings it returns against the current
  source. No network call; findings are advisory, and the model named in the file is asserted, not
  verified.
- Remote review (E10c): `ascout review --remote-model [--dry-run]`, off by default. An operator-paid model
  on a third-party API, sent only with an account-level config that lists the repository, a credential
  by reference, a clean Gitleaks scan of the exact payload, public DNS answers, and the host typed at the
  terminal. Ascout never pays; findings are advisory.
- AI review in pull requests (E10f), optional: `ascout pr-ai-review` and `ascout pr-ai-publish`, with the
  template `docs/examples/ascout-pr-ai-review.yml`. One advisory comment per trusted maintainer's PR; the
  model key and any write token never share a job, and no check run is created or changed.
- Development dependencies: `minimatch` under Jest's `glob` is overridden to a fixed version (Dependabot
  alert #3). The remaining development-only `deepmerge` alert has no fixed release yet. Production
  dependencies have no known advisories.

## 0.3.0 (2026-11-13)

Released on GitHub only, not on npm: https://github.com/TheHalfMoon/Ascout/releases/tag/v0.3.0.
Changes since `v0.2.0`:

### Breaking: local AI review (`--local-model`)

- **Config location.** `review-provider.json` is now found from the operating-system account only.
  `HOME`, `XDG_CONFIG_HOME`, `APPDATA`, and `ASCOUT_CONFIG_HOME` no longer move it. Windows uses
  `AppData\Roaming\ascout` under the home folder; elsewhere it is `~/.config/ascout`. A config kept
  somewhere else must be moved there.
- **Endpoint.** The endpoint must name an explicit, nonzero port, for example
  `http://127.0.0.1:11434`.
- **Ownership (POSIX).** A config owned by another account, or one that is writable by others, or
  whose folder is, is refused.
- **What isn't sent.** Untracked files and secret-named files are no longer sent to the model, so
  they stay unreviewed.

### Changes

- GitHub PR integration, run by the customer on the customer's own runners: `ascout pr-evidence`,
  `ascout pr-publish`, and the collect and publish workflows (#716–#718). See
  `docs/GITHUB_INTEGRATION.md`.
- Per-repository team policy for the PR check, `.github/ascout-policy.json` (#719).
- The security NOT_RUN reason no longer shows an internal phase label (#720).
- Local AI review (E10a, #723): a provider interface. Also hardening: the config location comes from
  the OS account, proxy settings are ignored, untracked and secret-named files are never sent, the
  model's reply is redacted, and an explicit port is required.
- Local AI review (E10b, #724): `"provider": "openai-compatible"` for loopback servers that speak the
  OpenAI-compatible chat API.
- GitHub App mode for the PR check (C1, #728 and C1b). `pr-publish` can post the Ascout check as
  your own GitHub App, so a ruleset can require it from that App alone. It ships with a
  dependency-free entry point, `dist/github/publish-cli.js`, a hardened workflow template, and a
  setup guide. It is not yet proven live.
- MCP (E11a): two read-only tools. `ascout_policy` reports the team policy in the working tree.
  `ascout_last_check` reports what the newest completed check run recorded, and whether its
  recorded source state equals the working tree. Both have assurance `NONE`.
- `check`: a narrowed Vitest pass that selects no test (for example, when only a release script
  changed) now widens to one full pass, instead of reporting an integrity error (#734, #735).

## 0.2.0 (2026-11-10)

Published as a GitHub Release on 2026-11-10 (tag `v0.2.0` at `0741873`) with a build-provenance
attestation. Not on npm. The founder waived the independent human security review and human R1 for this release; neither
was performed. The release was checked by independent AI security reviews, audits, and CI instead.

Changes on `main` since `v0.1.0` (55688b5, GitHub release 2026-09-12).

### Breaking: exit codes changed since 0.1.0

| Command | 0.1.0 exit when nothing ran | 0.2.0 exit |
|---|---|---|
| `ascout review` | `0` | `4` (not run) |
| `ascout test` | `0` | `4`, or the `check` result for profiles that run it |
| `ascout security` | `1` | `4`; findings exit `1` |
| Most operational errors | `1` | `2` |
| Source changed during the run | — | `3` |

`0` now means the applicable work completed, and `4` is never a pass. Check scripts that test only for
`0` or non-zero.

- **Truthful exits (Amendment A07).** `review`, `test`, and `security` exit `4` when required work
  did not run. Before, `review` and `test` exited `0` and `security` exited `1` without running
  anything. Most operational errors exit `2`, and a source change during an operation exits `3`.
  Scripts that relied on the old codes must change. See README "Exit semantics".
- **Hostile repositories are refused.** Ascout exits `2` on a partial clone, a repository with a
  Git submodule, or a path with a Git `filter` attribute (including `git-lfs`).

### Added

- `ascout test` runs `check` for the standard, deep, and release profiles. Deep and release
  report the engines that don't run yet.
- `ascout security` runs Gitleaks 8.30.1 when you opt in with `ASCOUT_GITLEAKS_PATH`. Each
  binary is digest-pinned for linux-x64, darwin-arm64, and win-x64. A scan with no findings
  exits `4`, because Gitleaks can't show its coverage.
- `ascout review --local-model`: advisory review by a model you run in Ollama on loopback,
  authorized in your own config directory. It is never human review.
- `ascout doctor --format json`.
- `ascout mcp`: a local stdio MCP server with four read-only tools. It opens no socket and
  takes no options.
- Every `ascout test` report states the containment: T0, trusted-local, with no filesystem or
  network isolation.

### Security

- Git runs with hostile configuration neutralized: no fsmonitor, hooks, external diff, pager,
  or repository-chosen helpers.
- A bounded execution broker for pinned engines. It provides an empty environment, output and
  time caps, source binding, and process-tree teardown.
- The fixes from the 2026-11-08 security review (#667–#696).
- Ctrl-C stops a running task's process tree.
- Fixes from independent AI security reviews of this release candidate (separate contexts; not a
  human review, which the founder waived):
  - a local-model finding counts only on a changed line;
  - the model reporting nothing exits `4`, not `0`;
  - the data fence is escaped in any case;
  - an MCP call can't overlap a tool that is still stopping, and synchronous tools respect their
    deadline;
  - MCP output respects backpressure, and the result cap applies to the final frame.

### Fixed

- `ascout test` no longer completes when the test task selected no tests, and pytest no
  longer passes on its exit code alone.
- The packed tarball can write receipts, because the receipt schema is embedded.

### Known limits

- Supported: Linux x64, macOS arm64, and Windows x64, on Node 22 and 24. Other platforms are
  unsupported.
- `check` receipts still record `ascout_version: "0.1.0-m1"`. Receipt v1.0 is byte-frozen, so the
  receipt producer's version string doesn't follow the package version.
- Trusted-local only: Ascout runs your repository's own tools with your rights. Do not run it
  on code you don't trust.
- `test --profile deep` and `release` exit `4`, because mutation, fuzz, and browser engines
  don't run yet.
- Runtime dependencies other than `cross-spawn` and `playwright` resolve to their newest compatible
  versions at install time; no shrinkwrap ships. Install with `--ignore-scripts` to keep any
  dependency's install scripts from running.
- Uninstalling leaves each repository's `.ascout/` and any review-provider config in your user
  config directory.

## 0.1.0 (GitHub release, 2026-09-12)

M1 changed-code verification receipts, plus nested Jest and Vitest configuration fidelity for a
single package (M2). The release asset is `thehalfmoon-ascout-0.1.0.tgz`, SHA-256
`0d2e6dd35cd1661c57a4765de9a732b4a8339f98072485eef2bf1c3295c17cd5`. It was not published to npm.
