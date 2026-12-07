# Ascout Universal Coding-Agent & MCP Integration

Ascout is model-agnostic and IDE-agnostic. Coding agents inspect verification state safely over **Model Context Protocol (MCP) stdio** (`ascout mcp`) and submit verifiable completion manifests through `ascout verify --claims`.

---

## 1. MCP Server Architecture (`ascout mcp`)

- **Transport:** Line-delimited JSON-RPC 2.0 over stdin/stdout (no network port or listener).
- **Negotiated protocol versions:** `2025-11-25` (including SEP-1303 `isError: true` tool input feedback), `2025-06-18`, `2025-03-26`, and `2024-11-05` (returning JSON-RPC `-32602` on invalid args).
- **Clean lifecycle:** Handles cancellation notifications, enforces per-tool timeouts and payload byte caps, rejects unknown tools (`-32602`) and unknown methods (`-32601`), and exits `0` on stdin EOF with clean stderr.

### Read-Only MCP Tools & Honest `assurance` Mapping

None of the MCP tools execute arbitrary repository build/test scripts:

| Tool | Timeout | What It Returns | `assurance` Contract |
| --- | --- | --- | --- |
| `ascout_review` | 120s | Deterministic diff review (`REV001–REV018`) | `COMPLETE`, `FINDINGS`, `DRIFT`, or `INCOMPLETE` |
| `ascout_security` | 600s | Static audit (`SEC001–SEC023`) + optional pinned Gitleaks | `COMPLETE`, `FINDINGS`, `DRIFT`, or `INCOMPLETE` |
| `ascout_doctor` | 60s | Toolchain, stack, and repository diagnostic | Always `NONE` |
| `ascout_test_plan` | 5s | Default deterministic test profile plan (executes nothing) | Always `NONE` |
| `ascout_policy` | 5s | Working-tree `.github/ascout-policy.json` preview | Always `NONE` |
| `ascout_last_check` | 60s | Latest `.ascout` check receipt vs current source state | Always `NONE` |
| `ascout_evidence` | 15s | Stored CAS evidence ledger + SHA-256 integrity status | Always `NONE` |
| `ascout_release` | 30s | Read-only release readiness across stored CAS evidence | Always `NONE` |
| `ascout_sbom` | 15s | Deterministic CycloneDX 1.5 SBOM, SPDX license summary, and offline OSV matches | Always `NONE` |
| `ascout_capabilities` | 5s | Supported claim predicates, rules, provenance formats, and integrations | Always `NONE` |

---

## 2. Verified Host CLI Qualification

Local CLI discovery and stdio MCP protocol round-trips were verified in an isolated workspace on Windows:

| Agent / Tool CLI | Observed Local Version | Config Format Verified | Protocol Qualification |
| --- | --- | --- | --- |
| **Claude Code** (`claude`) | `2.1.291 (Claude Code)` | `.mcp.json` | Validated JSON round-trip & 8-tool MCP handshake (`2025-11-25` & `2024-11-05`) |
| **OpenAI Codex CLI** (`codex`) | `codex-cli 0.163.0` | `.codex/config.toml` | Validated TOML `[mcp_servers.ascout]` config & stdio MCP framing |
| **Gemini CLI** (`gemini`) | `0.62.0` | `.gemini/settings.json` | Validated JSON round-trip & stdio MCP framing |
| **OpenCode** (`opencode`) | `opencode v2.3.2` | `opencode.json` | Validated local MCP entry format |
| **Cursor** | Config schema | `.cursor/mcp.json` | Validated `mcpServers.ascout` config round-trip |
| **Antigravity** | IDE / Agent | `.gemini/antigravity/mcp_config.json` | Validated stdio `command` + `args` schema |
| **Zain** | Stdio MCP harness | Stdio JSON-RPC (`ascout mcp`) | Verified handshake, 8 tool invocations, and clean EOF shutdown |

> Supporting local companion CLI also detected on `PATH`: `graft` (`0.21.1`).

---

## 3. Automated Scaffolding & Drop-In Configuration Examples

Run non-destructive setup directly from your repository root using portable `npx --no-install ascout mcp` entries (no machine-specific absolute paths):

```sh
ascout init --agent all --hooks --ci
```

To configure a single coding agent (`claude`, `codex`, `cursor`, `gemini`, `opencode`, or `antigravity`):

```sh
ascout init --agent claude
```

### Claude Code / Cursor (`.mcp.json` / `.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "ascout": {
      "command": "node",
      "args": ["/path/to/Ascout/dist/cli.js", "mcp"],
      "cwd": "/path/to/repo"
    }
  }
}
```

### OpenAI Codex CLI (`.codex/config.toml`)

```toml
[mcp_servers.ascout]
command = "node"
args = ["/path/to/Ascout/dist/cli.js", "mcp"]
cwd = "/path/to/repo"
```

### Gemini CLI (`.gemini/settings.json`)

```json
{
  "mcpServers": {
    "ascout": {
      "command": "node",
      "args": ["/path/to/Ascout/dist/cli.js", "mcp"],
      "cwd": "/path/to/repo",
      "trust": false
    }
  }
}
```

### OpenCode (`opencode.json`)

```json
{
  "mcp": {
    "ascout": {
      "type": "local",
      "command": ["node", "/path/to/Ascout/dist/cli.js", "mcp"],
      "enabled": true
    }
  }
}
```

---

## 4. Recommended Agent Verification Loop

1. **Before claiming completion:** Run `ascout check --sandbox` followed by `ascout evidence record --from-run latest`, run `ascout review --base main` and `ascout security` (and `ascout browser --record` / `ascout runtime --record` when applicable).
2. **Emit structured claims:** Have the agent declare explicit `ClaimPredicateKindV1` assertions (`files_created`, `files_modified`, `files_deleted`, `files_changed`, `code_implemented`, `build_succeeded`, `tests_executed`, `tests_passed`, `security_clean`, `security_vulnerability_fixed`, `performance_benchmark_verified`, `benchmark_verified`, `browser_verified`, `app_installed`, `api_endpoint_verified`, `desktop_app_launched`, `installer_verified`, `artifact_matches_manifest`, `regression_resolved`, `feature_implemented`, `no_regressions`, `runtime_healthy`, `evidence_recorded`, `git_commit_verified`, `pull_request_verified`, `ci_verified`, `deployment_verified`, `release_artifacts_verified`, `project_completed` — covering all 24 canonical v0.5 predicate kinds).
3. **Bind, attest, and verify:** Execute `ascout verify --claims <file> --record --format json`, `ascout evidence attest latest`, and `ascout release --record --format json`.
4. **Honest reporting:** If `verify` or `release` returns exit `4` (`INCOMPLETE`) or `1` (`REFUTED` / `BLOCKED`), never summarize the run as complete.
