# Ascout Post-0.4.0 Engineering Roadmap

This document records non-authoritative post-`0.4.0` priorities following completion of the Amendment A10 and self-assurance qualification program.

## 1. Founder-Reserved Release Execution

1. **Tagging, GitHub Release & Build Provenance (`v0.4.0`):** Trigger `.github/workflows/release-candidate.yml` with `attest: true` on `main` (through founder approval on the `release-attest` environment), verify bit-identical tarballs across all 6 OS/Node lanes, and publish the GitHub Release + tag if desired.
2. **Optional npm Registry Publication:** Remains founder-reserved (`package.json` keeps `"private": true` until npm scope ownership authentication and publication authorization are explicitly supplied).

## 2. Scale, Accuracy & Platform Engineering Priorities

1. **Sharded >1,500-File Security Scanning:** Add deterministic batching/cursor continuation for large monorepos that currently hit `SECURITY_MAX_FILES = 1500` (`PARTIAL` / exit `4`), plus explicit handling for inline Rust `#[cfg(test)]` modules distinct from separate `tests/` directories.
2. **Windows AppContainer CI Speedup:** Consolidate repeated live AppContainer provisioning in `tests/containment-windows-task-sandbox.test.ts` (~27m on `windows-2025`) to give Windows CI >15m headroom under the 45-minute runner cap.
3. **Incremental Large-Diff Review Streaming:** Optimize `ascout review --commit HEAD` when inspecting initial monorepo commits exceeding 1,000 changed files.
4. **Statement-Level Coverage Contract (Amendment A08):** Ratify Amendment A08 before evolving frozen `ReceiptV1` / `ClaimAssessmentV1` schemas beyond LCOV line exercise (`EXERCISED` / `NOT_EXERCISED` / `UNRESOLVED`).
5. **Organization & Fleet Policy Enhancements:** Customer-hosted policy synchronization and signed attestation bundles (keeping core CLI, MCP, Studio, and CAS verification 100% free, local-first, offline, and Apache-2.0).
