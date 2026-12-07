# Ascout Cross-Repository Dogfooding Qualification

To validate Ascout against production-scale codebases across TypeScript, JavaScript, Python, Rust, web apps, APIs, desktop applications, and MCP servers, Ascout was executed in **read-only isolated clones** of nine Halfmoon repositories.

> **Confidentiality Guarantee:** Public repository metrics include observed rule counts and illustrative findings. Private repositories (**Private Repo A** and **Private Repo B**) were evaluated strictly locally in disposable clones; only redacted aggregate metrics (file counts, exit codes, durations, rule counts) are disclosed below — **no repository names, file paths, source excerpts, host paths, or secrets**.

---

## 1. Qualification Matrix (9 Repositories)

| Repository | Visibility | Primary Stack(s) | `doctor` Exit | `security` Scanned / Unsup. | `security` Findings (Exit) | Rule Breakdown | `review --commit HEAD` Findings | `test --plan` Exit |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **Orcel** | Public | Rust, Python, TS/JS | `0` (19.0s) | `1,500` / `690` | `9` (`1`) | `SEC008`: 8, `SEC002`: 1 | `0` (`exit 4`) | `0` (0.6s) |
| **Wispral** | Public | Python, TS/JS, CI | `0` (17.5s) | `513` / `551` | `63` (`1`) | `SEC010`: 51, `SEC004`: 10, `SEC001`: 1, `SEC006`: 1 | `0` (`exit 4`) | `0` (0.7s) |
| **Zain** | Public | TS/JS, MCP, Node | `0` (14.0s) | `333` / `202` | `0` (`4`) | Clean on scanned scope | Timeout @ 120s (`-1`) | `0` (1.1s) |
| **Montral** | Public | TS/JS, SQL, Docker, CI | `0` (15.0s) | `672` / `448` | `112` (`1`) | `SEC003`: 64, `SEC010`: 43, `SEC004`: 3, `SEC001`: 1, `SEC012`: 1 | Timeout @ 120s (`-1`) | `0` (0.7s) |
| **Ninerr** | Public | TS/JS, Build Scripts | `0` (10.2s) | `597` / `320` | `1` (`1`) | `SEC002`: 1 | `5` (`REV004`, `exit 1`) | `0` (0.7s) |
| **Bostan** | Public | Rust, TS/JS, Docker | Timeout (`-1`) | `1,500` / `2,400` | `14` (`1`) | `SEC008`: 9, `SEC012`: 4, `SEC001`: 1 | `0` (`exit 4`) | `0` (0.5s) |
| **MedScale** | Public | Rust, TS/JS, API | `0` (28.3s) | `1,500` / `1,869` | `1` (`1`) | `SEC008`: 1 | Timeout @ 120s (`-1`) | `0` (3.3s) |
| **Private Repo A** | Private (Redacted) | TS/JS, MCP, CI | `0` (13.9s) | `303` / `156` | `11` (`1`) | `SEC010`: 11 | `0` (`exit 4`) | `0` (1.0s) |
| **Private Repo B** | Private (Redacted) | TS/JS, Web, CI | `0` (24.2s) | `1,500` / `641` | `5` (`1`) | `SEC004`: 5 | Timeout @ 120s (`-1`) | `0` (0.6s) |

All 9 repositories returned `release` verdict `INCOMPLETE` (`exit 4`) where completed cleanly (expected because isolated clones had not recorded all required CAS evidence domains such as `ascout check` + `ascout evidence record --from-run latest`), and two very large monorepos (`Bostan`, `MedScale`) hit the 120s Windows subprocess timeout on `release` (matching `doctor` / `review --commit HEAD` latency on huge git trees).

---

## 2. Key Engineering Findings & Fixes Driven by Dogfooding

### A. Python `SEC007` False-Positive Resolution (`Orcel`)

- **Baseline (`0.3.2`):** Scanning `Orcel` reported `1` `SEC007` finding in `apps/orcel-agent/orcel_agent/loop_detection.py` where `hashlib.md5(..., usedforsecurity=False)` was used strictly as a non-cryptographic loop-detection fingerprint.
- **Root Cause:** `scanPythonFile` in `src/assurance/security/audit-rules.ts` matched `hashlib.md5(` without exempting Python's standard explicit `usedforsecurity=False` flag.
- **Fix & Re-verification (PR #810):** Updated `SEC007` to exempt `usedforsecurity=False` and re-ran `Orcel`: `SEC007` findings dropped from `1 -> 0` (leaving only real findings in test/fixture/Rust files).

### B. Rust Security & Review Expansion (`Orcel`, `Bostan`, `MedScale`)

- **Baseline (`0.3.2`):** `Orcel` scanned `726` files because `.rs` and `Cargo.toml`/`Cargo.lock` were excluded by static security recon.
- **Upgrade (PR #810):** Added `.rs`, `Cargo.toml`, and `Cargo.lock` support in `audit-recon.ts`, Rust scanning (`SEC002`, `SEC003`, `SEC006`, `SEC007`, `SEC008`) and `Cargo.toml` HTTP git URL checking (`SEC014`) in `audit-rules.ts`, plus `stripRustCommentsAndStringsV2` and Rust `REV003`/`REV009`/`REV012` in `deterministic-review.ts`.
- **Re-verification:** `Orcel` scanned files jumped from `726 -> 1,500` (cap), surfacing `SEC008` in Rust contracts (`crates/orcel-contracts/src/browser_impact.rs:388`) and `SEC002` in Rust shell invocation; `MedScale` surfaced a `SEC008` pattern match in `crates/medscale-contracts/src/institutional.rs:446` (`test.rs` fixtures in Rust are distinct from JS/TS/Py only if under `tests/` directories).

### C. Self-Assurance on Ascout Itself

- **Pre-PR #809 (`0.3.2`):** Ascout reported `6` `SEC001` findings in its own Linux/macOS/Windows Python sandbox sidecars (`tests/` / harness helpers).
- **Resolution (PR #809 & PR #810):** Eliminated every root cause without blanket suppressions; `Ascout` now passes `ascout security --format json` (`689–691` files scanned) and `ascout review --base main --format json` with **`0` findings**.

---

## 3. Honest Scope & Known Operational Limits

1. **1,500-file security cap (`SECURITY_MAX_FILES = 1500`):** Large monorepos (`Orcel`, `Bostan`, `MedScale`, and `Private Repo B`) hit the deterministic 1,500-file cap (`coverage.state = "PARTIAL"`). Static `ascout security` scans always exit `4` (`INCOMPLETE`, `NO_FINDINGS_STATIC_PARTIAL_COVERAGE`) when 0 findings are detected—even under 1,500 files—because static rules alone never claim absence of vulnerabilities (`exit 0` is reserved for full release/check gates).
2. **Large single-commit diffs (`review --commit HEAD`):** Huge initial/squash commits on `Zain`, `Montral`, `MedScale`, and `Private Repo B` exceeded the 120s Windows subprocess budget under the dogfooding harness; incremental branch diffs (`--base main`) complete cleanly within seconds.
3. **Rule heuristics vs runtime proof:** Static rules (`SEC001–SEC020`) establish candidate attack surfaces and insecure sinks (plus pattern matches in inline unit-test modules inside Rust `.rs` files such as `tests.rs` / `state.rs`); exploitability still requires context review or runtime verification.
