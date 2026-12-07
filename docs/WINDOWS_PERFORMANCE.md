# Ascout Windows Performance & Benchmark Qualification

Ascout targets parity across Linux, macOS, and Windows without sacrificing containment or deterministic tree-digest accuracy. On Windows, spawning per-file processes or redundant `git` tree walks dominates latency. This document records the verified Windows performance measurements before and after Wave 1–3 optimizations.

---

## 1. Windows Native Benchmark Evolution (`win32`, `Node.js v24.19.0`)

| Measurement | Pre-PR #809 (`0.3.2` @ `0d10b36`) | Post-PR #809 (Batched Git + Tree-Walk) | PR 3 (`AscoutBench` 61-Case Template Optimization) | Net Improvement vs `0.3.2` |
| --- | --- | --- | --- | --- |
| `readTreeDigestV1('.')` | `15,859 ms` | `7,821 ms` | `7,821 ms` (unchanged engine) | **2.03x faster** |
| `ascout security --format json` | `38,165 ms` (exit `1`, `6` findings) | `15,470 ms` (exit `4`, `0` findings, `689` files, `151.5 MB` RSS) | `0` findings (`691+` files) | **2.47x faster** |
| `ascout benchmark --format json` | `89,775 ms` (`14` cases) | `45,878 ms` (`14` cases, stored in `history-v0.3.2.json`) | **`30,236 ms`** (`61` cases / `16` holdouts, **`125.4 MB` peak RSS**) | **2.97x faster** at **4.36x case count** |

### Why Latency Dropped

1. **Batched repository state reads (PR #809, `src/git.ts`):** Replaced sequential git subprocess overhead during `readTreeDigestV1` and `composeSourceState` with consolidated directory/tree hashing.
2. **Single-template git cloning & cached identity in `AscoutBench` (PR 3, `src/benchmark/suite.ts`):** `runBenchmarkSuiteV1` initializes `_template` once with `initGitRepoFixture`, clones fixture repos via `cpSync`, and passes `templateEvSource` / `readSourceState` into isolated read-only checks instead of spawning redundant `git init` and tree walks per case.

---

## 2. Expanded `AscoutBench` v0.4 Track Breakdown (Measured on Windows)

Measured live via `node dist/cli.js benchmark --format json`:

| Track | Cases Passed | Holdouts Passed | TP | FP | FN | TN | Precision | Recall | FPR | FNR | Duration (`win32`) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `review` | `19/19` | `4/4` | `16` | `0` | `0` | `3` | `1` | `1` | `0` | `0` | `12 ms` |
| `security` | `21/21` | `4/4` | `18` | `0` | `0` | `3` | `1` | `1` | `0` | `0` | `10,771 ms` |
| `evidence_integrity` | `7/7` | `2/2` | `6` | `0` | `0` | `1` | `1` | `1` | `0` | `0` | `232 ms` |
| `claim_verify` | `8/8` | `3/3` | `3` | `0` | `0` | `5` | `1` | `1` | `0` | `0` | `7,719 ms` |
| `release_readiness` | `6/6` | `3/3` | `5` | `0` | `0` | `1` | `1` | `1` | `0` | `0` | `1,927 ms` |
| **Total** | **`61/61`** | **`16/16`** | **`48`** | **`0`** | **`0`** | **`13`** | **`1.000`** | **`1.000`** | **`0.000`** | **`0.000`** | **`30,236 ms`** |

---

## 3. Local Companion Tool Comparison (`benchmarks/compare-local-tools.mjs`)

On a seeded synthetic TypeScript fixture containing one type mismatch, weak cryptography (`SEC007`), dynamic execution (`SEC001`/`REV002`), path traversal (`SEC015`/`REV010`), empty catch (`REV004`), and one clean file (`win32`, `Node.js v24.19.0`):

| Tool | Observed Status | Duration | Output Summary |
| --- | --- | --- | --- |
| `ascout security` | `exit 1` | `~2,533 ms` | `3` findings (`SEC001`, `SEC015`, `SEC007`) |
| `ascout review` | `exit 1` | `~3,614 ms` | `3` findings (`REV002`, `REV010`, `REV004`) |
| `tsc --noEmit` | `exit 2` (`DIAGNOSTICS`) | `~3,091 ms` | `3` TypeScript diagnostics |
| `npm audit --json --offline` | `exit 1` (`ENOLOCK`) | `~3,305 ms` | Reports missing lockfile (`ENOLOCK`) |
| `graft` (`0.21.1`) | `AVAILABLE` | `~3,155 ms` | Detected on local `PATH` |
| `ocr` (`open-code-review v1.14.9`) | `AVAILABLE` | `~788 ms` | Detected on local `PATH` |

> **Scope Note:** `ascout`, `tsc`, and `npm audit` address orthogonal verification surfaces (security/review static rules vs type safety vs lockfile advisories) and are not interchangeable substitutes.

---

## 4. Windows CI 45-Minute Budget Management

On GitHub Actions `windows-2025`, full AppContainer provisioning tests (`tests/containment-windows-task-sandbox.test.ts` + `tests/check-sandbox-native.test.ts`) dominate runtime (~30.3 minutes across live AppContainer isolation runs). Keeping offline unit/benchmark suites compact keeps `windows-2025` CI runs safely within ~40–41 minutes (<45 minute workflow limit).
