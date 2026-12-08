# Ascout `0.6.0` Capability Inventory & World-Class Code Intelligence Architecture

**Status:** Wave A Baseline Architecture Specification  
**Baseline:** `main` @ `fa4d48c6622d55ea15570125ae933c787d1d7e69` (`@thehalfmoon/ascout@0.5.0`, `"private": true`, Apache-2.0)  
**Scale & Dependencies Audited:** `219` `src/` modules, `361` test files, `100` `docs/` files, single production runtime dependency (`cross-spawn@7.0.6`).  
**Frozen Contract Surfaces:** `src/receipt/**` and `src/assurance/contracts/**` MUST remain unmodified; all new `0.6.0` schemas extend in additive sibling modules (`src/intelligence/**`, `src/assurance/review/**`, `src/assurance/testing/**`, `src/assurance/formatters/**`).

---

## 1. Host Environment & Installed Tool Discovery (`main` @ `fa4d48c6`)

| Tool / Resource | Discovery Status | Measured Version / Note | Integration Posture |
| --- | --- | --- | --- |
| `node`, `npm`, `git`, `gh` | Installed | Node `>=22` (v24 host) | Core CLI runtime, Git wrapper, PR automation |
| `ocr` (Alibaba Open Code Review) | Installed | `v1.14.9` (`open-code-review`) | Substantive `ocr delegate` evaluation & optional engine |
| `opencode` | Installed | `v2.3.2` | Hardened optional CLI review adapter (`opencode-review-adapter.ts`) |
| `ollama` | Installed (inactive daemon) | `0.40.19` (stopped on low-RAM host) | Explicit loopback `ollama` provider; offline tests mock loopback HTTP cleanly |
| `cargo` / `clippy` | Installed | `clippy 0.1.100` | Optional Rust linter adapter |
| `ctags`, `graft`, `python` | Installed | Available on PATH (host `ctags` is Exuberant Ctags 5.8 without JSON output) | Optional Ctags adapter (`shell: false`, probes `--version`/JSON support), companion tooling |
| `claude`, `codex`, `gemini` | Installed | CLI integrations via `ascout init` | Supported zero-trust workspace scaffolding targets |
| `semgrep`, `ast-grep`, `gitleaks`, `trivy`, `syft`, `grype`, `osv-scanner`, `checkov`, `ruff`, `bandit`, `eslint`, `biome`, `gosec`, `llama-cli`, `pytest` | Not installed on host | Verified absent (`Get-Command` missing) | Pure-TS deterministic core always works offline; optional pinned binary & SARIF 2.1.0 adapters degrade cleanly without failing core checks |

---

## 2. Comprehensive 17-Domain Capability Inventory

Classification taxonomy: `Implemented and qualified` | `Implemented but unqualified` | `Partially implemented` | `Missing` | `Intentionally excluded` | `Externally blocked`.

| # | Domain | Status | Existing Assets to Preserve | Critical `0.6.0` Gaps Addressed |
| --- | --- | --- | --- | --- |
| 1 | **Code review** | `Partially implemented` | `REV001–REV018`, `structural-parser.ts`, `deterministic-review.ts`, `local-review-run.ts`, `remote-review.ts`, `delegated-review.ts` | Unified multi-layer pipeline fusing deterministic rules + CFG/taint + repo-intel context + multi-engine AI; Go/Java/SQL/YAML rules; safe fixes; SARIF/Markdown/JUnit/JSON |
| 2 | **Security review** | `Partially implemented` | `SEC001–SEC023`, `audit-engine.ts`, `audit-recon.ts`, `audit-sarif.ts`, `security-gitleaks.ts`, `sentrdel-sarif-import.ts` | Intra/1-hop interprocedural source-sanitizer-sink taint tracking; Terraform/K8s/Helm IaC rules; Go/Java security rules; CLI SARIF ingest; diff-scoped security mode |
| 3 | **Multi-engine orchestration** | `Partially implemented` | `execution-broker.ts`, `kernel/*`, `workflow/durable-harness.ts`, `dedup-correlation.ts`, `opencode-review-adapter.ts` | Bounded parallel engine scheduler, specialized engine routing, confidence calibration, cross-engine corroboration/dispute synthesis |
| 4 | **Repository understanding** | `Partially implemented` | `discovery.ts`, `audit-recon.ts`, `repository-presence.ts` | **Missing core:** incremental SHA-256 verified `.ascout/index/`, multi-language AST/symbol extraction, 6 typed graphs, `git log` churn/co-change coupling, blast-radius BFS |
| 5 | **Diff analysis** | `Implemented and qualified` | `src/git.ts`, `src/git-diff.ts`, `git-review-scope.ts` | Semantic diff classifier (generated/binary/migration/security/deps/config/test), token-budgeted hunk packing, blast-radius annotation |
| 6 | **Static analysis** | `Partially implemented` | `structural-parser.ts`, `tools/typescript.ts`, `tools/eslint.ts` | Optional dynamic `typescript` AST loader w/ pure-TS fallback, intraprocedural CFG (unreachable, missing return, unawaited promise, swallowed error, leak, null deref) & taint |
| 7 | **Finding validation** | `Partially implemented` | `location-validator.ts`, `injection-boundary.ts`, `finding-normalization.ts`, `claim-verifier.ts` (24 predicates) | Unified **6-state Finding Verification State Machine** (`CONFIRMED`, `STRONGLY_SUPPORTED`, `UNCONFIRMED`, `DISPUTED`, `REJECTED`, `EXTERNALLY_UNTESTABLE`) with full loss accounting |
| 8 | **Evidence generation** | `Implemented and qualified` | `cas-store.ts`, `manifest.ts`, `provenance.ts` (DSSE/in-toto/SLSA/Sigstore), `report.ts` | `--record` support on unified review pipeline + CAS attachment of dataflow traces & patch verification receipts |
| 9 | **Review receipts** | `Implemented and qualified` | Frozen `src/receipt/**`, `lcov.ts`, `exercise.ts`, `PrEvidenceV1` | Additive `StructuredReviewReportV3` envelope (leaving frozen `ReceiptV1` untouched; statement coverage stays deferred pending Amendment A08) |
| 10 | **GitHub integration** | `Implemented and qualified` | `src/github/*`, `src/assurance/publication/*`, `.github/workflows/ascout-pr-*.yml` | PR walkthrough/risk-heat Markdown summary, cross-revision finding fingerprint tracking (avoiding resolved re-posts), ```` ```suggestion ```` formatting helpers |
| 11 | **CLI** | `Implemented and qualified` | `src/cli.ts`, `src/command-functions.ts` (19 commands) | Unified JSON v3, SARIF 2.1.0 (with `codeFlows` + `fixes` + `partialFingerprints`), Markdown, and JUnit XML formatters + `ascout sbom` / index / verify flags |
| 12 | **Local execution** | `Implemented and qualified` | T1 `task-sandbox.ts` (`bwrap`, `sandbox-exec`, AppContainer), `check.ts`, `browser/`, `runtime/`, `mcp/`, `serve/` | Impacted-test selector via test-to-source graph + opt-in isolated diff-scoped mutation prober (`--mutate`) |
| 13 | **CI integration** | `Implemented and qualified` | 6 GitHub workflows + `scaffold.ts` (`ascout init --hooks --ci`) | SARIF & JUnit artifact emission + portable CI snippets |
| 14 | **Configuration** | `Partially implemented` | `src/config.ts`, `github/policy.ts`, `local-review-provider.ts`, `remote-review.ts` | Declarative `.ascout/boundaries.json` architecture rules + provider profiles while strictly preventing repo files from escalating egress/privileges |
| 15 | **Model providers** | `Partially implemented` | `review-provider.ts`, `local-review-provider.ts` (Ollama / OpenAI-compat loopback), `remote-review.ts`, `delegated-review.ts` | Explicit loopback provider probing (`ollama`, `llama.cpp`, OpenAI-compat), `opencode` + `ocr` delegate orchestration, strict zero-silent-remote-fallback |
| 16 | **Supply-chain security** | `Partially implemented` | `supply-chain.ts` (npm/pnpm/yarn/Cargo/requirements, CycloneDX 1.5, SPDX audit, 7 offline OSV advisories) | Diff-delta dependency risk check, `go.sum`/`poetry.lock`/`uv.lock` parsing, `--osv-db <dir>` offline JSON DB ingestion, import-graph reachability annotations |
| 17 | **Release qualification** | `Implemented and qualified` | `.github/scripts/rc-qualify.mjs` (24 checks), `release-candidate.yml`, `AscoutBench v0.5`, `compare-local-tools.mjs` | `AscoutBench v0.6` labeled real-defect/hard-negative multi-language benchmark + adversarial security harness + `0.6.0` reproducible release packet |

---

## 3. Upstream Source, License & Reuse Matrix

Hard provenance gate: **Apache-2.0 / MIT / BSD-3-Clause** patterns may be reimplemented in pure TypeScript with module attribution; **LGPL / GPL / BSL / Proprietary** sources are restricted to **architectural study ONLY or out-of-process CLI / SARIF 2.1.0 / JSON-RPC adapters** where the user supplies the external binary. Zero new mandatory runtime deps (`cross-spawn@7.0.6` remains the sole production dependency).

| Upstream Project | License | Architectural Benefit Adopted by Ascout | Integration Architecture |
| --- | --- | --- | --- |
| **Qodo PR-Agent** (`Codium-ai/pr-agent`) | Apache-2.0 (core) | Diff hunk classification, token-budgeted context packing, structured actionable schema | Native pure-TS `diff-classifier.ts` & `pipeline.ts` |
| **Alibaba OCR** (`alibaba/open-code-review`) | Apache-2.0 | Separation of deterministic file/rule resolution (`delegate`) from LLM judgment | Native context capsule builder + optional `ocr` delegate engine |
| **OpenCode** | MIT | Tool-grounded agentic code review over local workspace | Hardened `opencode-review-adapter.ts` behind `ReviewRunnerV1` |
| **SCIP** (Sourcegraph) | Apache-2.0 | Document-centric symbol FQN + `Definition \| Reference \| Import` occurrence roles | `.ascout/index/` shard model + pure-TS extractors |
| **Tree-sitter / ast-grep** | MIT | Error-tolerant line-indexed AST extraction & structural pattern matching | Lazy dynamic `typescript` AST (devDep) w/ pure-TS fallback + optional `sg --json` CLI adapter |
| **Semgrep / CodeQL** | LGPL-2.1 / Proprietary (MIT query libs) | Architecture study: intraprocedural source->sanitizer->sink taint & `codeFlows` | Clean-room native TS `cfg-taint.ts` + optional SARIF 2.1.0 ingest |
| **Universal Ctags / LSP** | GPL-2.0 / MIT spec | Tag taxonomy & definition/reference lookup | Strictly out-of-process optional `ctags --output-format=json` / stdio LSP JSON-RPC adapter; zero code vendoring |
| **Gitleaks / OSV-Scanner / Syft / Trivy / Grype / Checkov** | MIT / Apache-2.0 | 4-stage secret filter, lockfile OSV matching + CycloneDX 1.5, IaC rules | Native `supply-chain.ts` & `audit-rules.ts` extensions + optional SARIF/OSV-DB ingest |
| **Ruff / Bandit / ESLint / Biome / Clippy / gosec** | MIT / Apache-2.0 | Language-specific lint/CWE rules on changed files | Strictly opt-in out-of-process CLI adapters + native rule alignment (`--allow-repo-linters` for repo-local binaries) |
| **Stryker / PIT / mutmut** | Apache-2.0 / BSD-3-Clause | Diff-scoped syntactic mutation probing (`<`/`<=`, `!`, `&&`/`||`, returns) | Isolated temp-copy `--mutate` prober in `src/assurance/testing/` |
| **CodeRabbit, Greptile, Qodo, Graphite, SonarQube, Copilot Review, Codex Security** | Proprietary / LGPL | Issue fingerprinting across line shifts, call/import graph blast radius, multi-stage finding exploitability verification | Clean-room native `.ascout/index/`, semantic AST fingerprinting, 6-state verification engine |

---

## 4. Core `0.6.0` Technical Architecture

### 4.1 Repository Intelligence Engine (`src/intelligence/`)
1. **`types.ts`:** Language tags (`typescript`, `javascript`, `python`, `rust`, `go`, `java`, `sql`, `yaml`, `json`), symbol kinds, imports/exports/calls/type-relations/env-refs/API-routes/SQL-schemas, `RepoIndexManifestV1`, `BlastRadiusReportV1`, `ReviewContextSliceV1`.
2. **`parsers.ts`:** Optional dynamic `typescript` AST parser (zero mandatory runtime deps; deterministic JS/TS pure-TS fallback) plus structural extractors for Python, Rust, Go, Java, SQL, YAML, and JSON.
3. **`index-store.ts`:** Content-verified incremental index under `.ascout/index/` (256 shards, atomic temp+rename writes, 15,000-file / 512 KiB / 32 MiB ceilings, symlink rejection). **Security invariant:** every cached shard entry MUST match live `(byte_size, sha256)` on disk; forged or corrupt index data fails closed and rebuilds from source.
4. **`graph-engine.ts`:** Six typed graphs (`import`, `call`, `type`, `test`, `config`, `api_schema`), single bounded `git log` history analyzer (churn, distinct authors, bug-fix commit ratio, co-change coupling), `.ascout/boundaries.json` architectural layer checker, capped transitive reverse-BFS blast radius, and token-budgeted `retrieveReviewContextV1`.

### 4.2 Multi-Layer Coordinated Review Pipeline (`src/assurance/review/pipeline.ts`)
1. **Stage 0:** Git source-start snapshot & drift guard (`head_sha` + `tree_digest`).
2. **Stage 1:** Diff classifier (`generated`, `binary`, `migration`, `security_sensitive`, `deps`, `ci_config`, `test`, `docs`, `code`) + `isNeverSentPathV1` enforcement.
3. **Stage 2:** Repo-intel context retrieval (symbols, 1–2 hop callers/callees, impacted tests, co-change warnings, boundary violations).
4. **Stage 3:** Deterministic structural review (`REV001–REV018`) + intraprocedural CFG & source->sanitizer->sink taint engine + Go/Java/SQL/IaC rules.
5. **Stage 4:** Diff-scoped security audit (`SEC001–SEC023`) + dependency lockfile delta + optional SARIF/CLI adapters.
6. **Stage 5:** Optional local-first multi-engine AI orchestrator (explicit loopback discovery, zero silent remote fallback, context-enriched prompt capsules, `injection-boundary.ts` + `location-validator.ts` screening).
7. **Stage 6:** Evidence-driven **6-State Verification Model**: `CONFIRMED` | `STRONGLY_SUPPORTED` | `UNCONFIRMED` | `DISPUTED` | `REJECTED` (tracked in `loss_accounting`) | `EXTERNALLY_UNTESTABLE`.
8. **Stage 7:** Semantic cross-revision fingerprinting + fuzzy ±5-line clustering + blast-radius severity/confidence calibration + `StructuredReviewFindingV3`.
9. **Stage 8:** 4-gate mechanically validated advisory fix proposals + drift end-check -> JSON v3, SARIF 2.1.0 (`codeFlows` + `fixes`), Markdown, and JUnit XML formatters.

---

## 5. Dependency-Ordered Execution Roadmap (Waves A–J)

- **Wave A (PR #818):** Capability Inventory & `v0.6.0` Architecture Spec (`docs/architecture/ASCOUT_V06_CAPABILITY_AND_ARCHITECTURE.md`).
- **Wave B (PR #819):** Repository Intelligence Engine (`src/intelligence/{types,parsers,index-store,graph-engine}.ts` + poisoned-index/multi-language/BFS/git-history tests).
- **Wave C:** Deterministic CFG, Source->Sanitizer->Sink Taint, Diff Classifier & Go/Java/SQL/IaC Rules.
- **Wave D:** Security Delta, `--osv-db`/Lockfile Expansion & Hardened Optional CLI/SARIF Adapter Framework.
- **Wave E:** Multi-Layer Stages 0–8 Review Pipeline, 6-State Verification Engine & Semantic Calibration.
- **Wave F:** Local-First Multi-Engine AI Orchestrator (Ollama, OpenAI-compat loopback, OpenCode, OCR Delegate).
- **Wave G:** Test Intelligence (Impacted Tests, Untested-Change Rule, Isolated Diff Mutation `--mutate`), Validated Fix Proposals & PR Delta Workflows.
- **Wave H:** Output Formatters (SARIF `codeFlows`/Markdown/JUnit/JSON v3), CLI Enhancements (`ascout sbom`, `--record`, unified flags) & CI Templates.
- **Wave I:** Competitive Benchmark Suite (`AscoutBench v0.6`), Memory/Throughput Optimization & Adversarial Security Qualification.
- **Wave J:** Final `0.6.0` Release Packet, Multi-OS CI Verification, SBOM, Reproducible Artifacts & Upgrade Qualification (`0.5.0 -> 0.6.0`).
