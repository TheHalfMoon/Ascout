# Ascout Quickstart

**Verify everything AI ships. Models propose. Evidence decides.**

Ascout is an Apache-2.0, local-first, offline-capable verification and evidence ledger for AI-built software. Core checks, static security rules, deterministic diff review, CAS evidence verification, release gating, claim verification, MCP serving, and Ascout Studio require **no Ascout account, no mandatory cloud backend, and no paid AI inference**.

---

## 1. Local Build & Installation

> **Pre-publication notice:** `@thehalfmoon/ascout` currently has `"private": true` in `package.json` and is built or packed locally rather than installed from a public npm registry.

### Run from a local clone

```bash
git clone https://github.com/TheHalfMoon/Ascout.git
cd Ascout
npm ci
npm run build
node dist/cli.js doctor
```

### Install locally from a packed tarball (isolated consumer repo)

```bash
# Inside the Ascout repository:
npm run build
npm pack   # produces thehalfmoon-ascout-<version>.tgz

# Inside any target Git repository:
npm install --no-save /path/to/thehalfmoon-ascout-<version>.tgz
npx ascout doctor
```

---

## 2. Core Verification Workflows

Run all commands from the root of a supported Git repository with a clean commit history (`HEAD` resolved).

| Command | Purpose | Writes Evidence | Typical Exit Codes |
| --- | --- | --- | --- |
| `ascout init [--agent ... --hooks --ci]` | Non-destructive agent MCP, Git hook, and GitHub Actions workflow scaffolding | Optional files | `0`, `2` |
| `ascout doctor` | Inspect toolchain, runtimes, config, and repository health | No | `0`, `2` |
| `ascout check [--sandbox]` | Run allowlisted repository tasks (`--sandbox` enables T1 OS containment) and write a run receipt under `.ascout/runs/` | Run receipt (`ascout evidence record --from-run latest` commits to CAS) | `0`, `1`, `2`, `3`, `4` |
| `ascout evidence record --from-run latest` | Promote the latest `check` receipt into the tamper-evident CAS `.ascout/evidence/` ledger | Yes (`--from-run`) | `0`, `2` |
| `ascout review` | Run deterministic multi-language diff review (`REV001–REV018`, JS/TS, Python, Rust, Shell, JSON) | No | `0`, `1`, `2`, `3`, `4` |
| `ascout security` | Run deterministic static security audit (`SEC001–SEC023`, `--max-files`, `--shard`) plus optional pinned Gitleaks (always `INCOMPLETE` / exit `4` on zero findings per partial static coverage) | No | `1`, `2`, `3`, `4` |
| `ascout verify --claims <file>` | Verify structured agent completion claims (24 predicates, 6 classifications) against bound git state + CAS evidence | Optional (`--record`) | `0`, `1`, `2`, `3`, `4` |
| `ascout release` | Evaluate release readiness across recorded CAS evidence domains without masking failures or drift | Optional (`--record`) | `0`, `1`, `2`, `3`, `4` |
| `ascout serve [--allow-exec]` | Start loopback-only (`127.0.0.1`) Ascout Studio web UI | Via `--allow-exec` | `0`, `2` |
| `ascout mcp` | Serve 10 read-only JSON-RPC 2.0 MCP tools on stdio | No | `0`, `2` |
| `ascout benchmark` | Execute Ascout's offline 5-track `AscoutBench v0.5` regression & scalability suite | Optional (`--record`) | `0`, `1`, `2`, `3` |

### Understanding Exit Codes

- `0` (`COMPLETE` / `READY` / `VERIFIED`): Required checks ran cleanly over the claimed scope with zero confirmed findings or integrity failures.
- `1` (`FINDINGS` / `BLOCKED` / `REFUTED` / `FAILED`): Confirmed failure, security/review finding, tampered evidence, or contradicted claim.
- `2` (`OPERATIONAL_ERROR`): Invalid CLI usage, unsupported repository (e.g., subdirectory, unborn `HEAD`, partial clone, worktree/submodule edge case), or containment violation.
- `3` (`SOURCE_DRIFT`): Repository `HEAD` or tracked/untracked content digest changed during verification.
- `4` (`INCOMPLETE`): Checks could not cover 100% of the target surface (for example, static-only security scan without external DAST/model audit, empty/partial working-tree diff, or missing required evidence domains). **Heuristic findings never escalate directly to deterministic `REFUTED`.**

---

## 3. Verifying Agent Completion Claims

Create a `.ascout` claim manifest (for example `claims.json`):

```json
{
  "version": 1,
  "agent": "codex",
  "claims": [
    { "id": "c1", "kind": "files_changed", "paths": ["src/index.ts"] },
    { "id": "c2", "kind": "build_succeeded", "task": "build" },
    { "id": "c3", "kind": "tests_passed" },
    { "id": "c4", "kind": "security_clean" }
  ]
}
```

First run checks and record CAS evidence (plus optional `browser --record` / `runtime --record`), then verify claims:

```bash
node dist/cli.js check --sandbox
node dist/cli.js evidence record --from-run latest
node dist/cli.js review --base main --format json
node dist/cli.js security --format json
node dist/cli.js verify --claims claims.json --record --format json
```

Ascout binds verification to the exact current `HEAD`, working-tree digest, Node.js major version, and OS platform (`environment`), verifies CAS SHA-256 chain integrity, and rejects stale, narrow, tampered, or contradictory evidence.

---

## 4. Further Reading

- [AGENT_INTEGRATION.md](./AGENT_INTEGRATION.md) — MCP stdio server, 10 read-only tools, host CLI configs (Claude Code, Codex, Gemini CLI, OpenCode, Cursor, Antigravity, Zain).
- [SANDBOX_QUALIFICATION.md](./SANDBOX_QUALIFICATION.md) — 12-property 3-OS sandbox containment qualification & honest boundary disclosures.
- [DOGFOODING_QUALIFICATION.md](./DOGFOODING_QUALIFICATION.md) — Cross-language qualification results across 9 real repositories.
- [WINDOWS_PERFORMANCE.md](./WINDOWS_PERFORMANCE.md) — Windows optimization metrics, `AscoutBench` expansion, and local tool comparison.
