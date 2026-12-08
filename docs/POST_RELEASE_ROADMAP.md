# Ascout Post-0.5.0 Engineering Roadmap

This document records non-authoritative post-`0.5.0` priorities following completion of Waves 1–5 (`#813–#817`).

## 1. Founder-Reserved Release Execution

1. **Tagging, GitHub Release & Build Provenance (`v0.5.0`):** Trigger `.github/workflows/release-candidate.yml` with `attest: true` on `main` (through founder approval on the `release-attest` environment), verify bit-identical tarballs across all 6 OS/Node lanes, and publish the GitHub Release + tag if desired.
2. **Optional npm Registry Publication:** Remains founder-reserved (`package.json` keeps `"private": true` until npm scope ownership authentication and publication authorization are explicitly supplied).

## 2. Scale, Accuracy & Platform Engineering Priorities

1. **Inline Rust `#[cfg(test)]` Module Isolation:** Distinguish inline Rust test modules from separate `tests/` directories during `--shard` security scans (note `--max-files` and `--shard k/N` landed in `0.5.0` PR #813).
2. **Windows AppContainer CI Speedup:** Consolidate repeated live AppContainer provisioning in `tests/containment-windows-task-sandbox.test.ts` (~27m on `windows-2025`) to give Windows CI >15m headroom under the 45-minute runner cap.
3. **Incremental Large-Diff Review Streaming:** Optimize `ascout review --commit HEAD` when inspecting initial monorepo commits exceeding 1,000 changed files.
4. **Statement-Level Coverage Contract (Amendment A08):** Ratify Amendment A08 before evolving frozen `ReceiptV1` / `ClaimAssessmentV1` schemas beyond LCOV line exercise (`EXERCISED` / `NOT_EXERCISED` / `UNRESOLVED`).
5. **Organization & Fleet Policy Enhancements:** Customer-hosted policy synchronization and managed key-rotation directories (keeping core CLI, MCP, Studio, DSSE provenance, and CAS verification 100% free, local-first, offline, and Apache-2.0).
