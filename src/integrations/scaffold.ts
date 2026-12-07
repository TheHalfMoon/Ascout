import { chmodSync } from "node:fs";
import { basename, join, resolve } from "node:path";

import {
  ensureContainedPhysicalDirV1,
  readBoundedRegularFileV1,
  writeAtomicSafeRegularFileV1,
} from "../evidence/cas-store.js";

/** Supported coding-agent integration targets for `ascout init --agent`. */
export const AGENT_INTEGRATION_TARGETS = [
  "claude",
  "codex",
  "cursor",
  "gemini",
  "opencode",
  "antigravity",
] as const;

export type AgentIntegrationTargetV1 = (typeof AGENT_INTEGRATION_TARGETS)[number];
export type ScaffoldFileStatusV1 = "created" | "updated" | "kept";

export interface ScaffoldEntryResultV1 {
  readonly target: string;
  readonly path: string;
  readonly status: ScaffoldFileStatusV1;
}

export interface ScaffoldHooksResultV1 {
  readonly files: readonly ScaffoldEntryResultV1[];
  readonly activation_command: "git config core.hooksPath .githooks";
}

interface JsonAgentSpec {
  readonly kind: "json";
  readonly relPath: string;
  readonly containerKey: "mcpServers" | "mcp";
  readonly entryValue: Readonly<Record<string, unknown>>;
}

interface TomlAgentSpec {
  readonly kind: "toml";
  readonly relPath: string;
}

type AgentSpec = JsonAgentSpec | TomlAgentSpec;

const NPX_MCP_ARGS = ["--no-install", "ascout", "mcp"] as const;

const AGENT_SPECS: Readonly<Record<AgentIntegrationTargetV1, AgentSpec>> = {
  claude: {
    kind: "json",
    relPath: ".mcp.json",
    containerKey: "mcpServers",
    entryValue: { command: "npx", args: [...NPX_MCP_ARGS] },
  },
  cursor: {
    kind: "json",
    relPath: ".cursor/mcp.json",
    containerKey: "mcpServers",
    entryValue: { command: "npx", args: [...NPX_MCP_ARGS] },
  },
  gemini: {
    kind: "json",
    relPath: ".gemini/settings.json",
    containerKey: "mcpServers",
    entryValue: { command: "npx", args: [...NPX_MCP_ARGS], trust: false },
  },
  opencode: {
    kind: "json",
    relPath: "opencode.json",
    containerKey: "mcp",
    entryValue: { type: "local", command: ["npx", ...NPX_MCP_ARGS], enabled: true },
  },
  antigravity: {
    kind: "json",
    relPath: ".gemini/antigravity/mcp_config.json",
    containerKey: "mcpServers",
    entryValue: { command: "npx", args: [...NPX_MCP_ARGS] },
  },
  codex: {
    kind: "toml",
    relPath: ".codex/config.toml",
  },
};

const CODEX_TOML_BLOCK = [
  "[mcp_servers.ascout]",
  'command = "npx"',
  'args = ["--no-install", "ascout", "mcp"]',
  "",
].join("\n");

const PRE_COMMIT_HOOK = [
  "#!/usr/bin/env sh",
  "set -eu",
  "npx --no-install ascout review --staged",
  "",
].join("\n");

const PRE_PUSH_HOOK = [
  "#!/usr/bin/env sh",
  "set -eu",
  "npx --no-install ascout security",
  "npx --no-install ascout check --sandbox",
  "",
].join("\n");

const CI_VERIFY_WORKFLOW = [
  "name: Ascout Verification",
  "",
  "on:",
  "  pull_request:",
  "  push:",
  "    branches:",
  "      - main",
  "",
  "permissions:",
  "  contents: read",
  "",
  "jobs:",
  "  ascout:",
  "    name: ascout verify",
  "    runs-on: ubuntu-24.04",
  "    timeout-minutes: 15",
  "    steps:",
  "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4",
  "        with:",
  "          fetch-depth: 0",
  "          persist-credentials: false",
  "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4",
  "        with:",
  '          node-version: "24"',
  "          cache: npm",
  "      - name: Install dependencies",
  "        run: npm ci --ignore-scripts --no-audit --no-fund",
  "      - name: Run Ascout deterministic review",
  "        run: |",
  "          code=0",
  "          npx --no-install ascout review --base origin/main --format json || code=$?",
  '          if [ "$code" -eq 1 ] || [ "$code" -eq 2 ]; then exit "$code"; fi',
  "      - name: Run Ascout deterministic security audit",
  "        run: |",
  "          code=0",
  "          npx --no-install ascout security --format json || code=$?",
  '          if [ "$code" -eq 1 ] || [ "$code" -eq 2 ]; then exit "$code"; fi',
  "      - name: Run Ascout project checks",
  "        run: npx --no-install ascout check --clean-env",
  "",
].join("\n");

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Resolves `value` as an agent integration target name, or returns null when invalid. */
export function isAgentIntegrationTargetV1(value: string): value is AgentIntegrationTargetV1 {
  return (AGENT_INTEGRATION_TARGETS as readonly string[]).includes(value);
}

const MAX_CONFIG_FILE_BYTES = 1024 * 1024;

function readSafeExistingRegularTextV1(absPath: string, relLabel: string): string | null {
  const res = readBoundedRegularFileV1(absPath, MAX_CONFIG_FILE_BYTES);
  if (res.kind === "missing") return null;
  if (res.kind === "unsafe") {
    throw new Error(`Refusing to read or overwrite symlink/non-regular/oversized file: ${relLabel}`);
  }
  return res.bytes.toString("utf8");
}

function writeAtomicScaffoldFileV1(absPath: string, content: string, mode = 0o644): void {
  writeAtomicSafeRegularFileV1(absPath, content.replace(/\r\n/gu, "\n"));
  chmodSync(absPath, mode);
}

function scaffoldSingleJsonAgentV1(
  root: string,
  target: AgentIntegrationTargetV1,
  spec: JsonAgentSpec,
): ScaffoldEntryResultV1 {
  const segments = spec.relPath.split("/");
  const fileName = segments.pop()!;
  const dirAbs = ensureContainedPhysicalDirV1(root, segments, true)!;
  const absPath = join(dirAbs, fileName);
  const existing = readSafeExistingRegularTextV1(absPath, spec.relPath);
  if (existing === null) {
    const payload = { [spec.containerKey]: { ascout: spec.entryValue } };
    writeAtomicScaffoldFileV1(absPath, `${JSON.stringify(payload, null, 2)}\n`);
    return { target, path: spec.relPath, status: "created" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(existing);
  } catch {
    throw new Error(`Existing ${spec.relPath} is not valid JSON; refusing to overwrite.`);
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(`Existing ${spec.relPath} must contain a top-level JSON object.`);
  }
  const containerRaw = parsed[spec.containerKey];
  if (containerRaw !== undefined && !isPlainRecord(containerRaw)) {
    throw new Error(`Existing ${spec.relPath} field "${spec.containerKey}" must be a JSON object.`);
  }
  const container = containerRaw ?? {};
  if (Object.prototype.hasOwnProperty.call(container, "ascout")) {
    return { target, path: spec.relPath, status: "kept" };
  }
  const updated = {
    ...parsed,
    [spec.containerKey]: {
      ...container,
      ascout: spec.entryValue,
    },
  };
  writeAtomicScaffoldFileV1(absPath, `${JSON.stringify(updated, null, 2)}\n`);
  return { target, path: spec.relPath, status: "updated" };
}

function scaffoldCodexAgentV1(root: string, spec: TomlAgentSpec): ScaffoldEntryResultV1 {
  const dirAbs = ensureContainedPhysicalDirV1(root, [".codex"], true)!;
  const absPath = join(dirAbs, basename(spec.relPath));
  const existing = readSafeExistingRegularTextV1(absPath, spec.relPath);
  if (existing === null) {
    writeAtomicScaffoldFileV1(absPath, CODEX_TOML_BLOCK);
    return { target: "codex", path: spec.relPath, status: "created" };
  }
  if (/^\s*\[mcp_servers\.ascout\]\s*(?:#.*)?$/mu.test(existing)) {
    return { target: "codex", path: spec.relPath, status: "kept" };
  }
  const normalizedExisting = existing.replace(/\r\n/gu, "\n");
  let nextText: string;
  if (normalizedExisting === "") {
    nextText = CODEX_TOML_BLOCK;
  } else if (normalizedExisting.endsWith("\n")) {
    nextText = `${normalizedExisting}\n${CODEX_TOML_BLOCK}`;
  } else {
    nextText = `${normalizedExisting}\n\n${CODEX_TOML_BLOCK}`;
  }
  writeAtomicScaffoldFileV1(absPath, nextText);
  return { target: "codex", path: spec.relPath, status: "updated" };
}

/**
 * Generates or non-destructively merges local MCP configuration files for the requested AI coding
 * agents using `npx --no-install ascout mcp` with no machine-specific paths.
 */
export function scaffoldAgentConfigsV1(
  repoRoot: string,
  targets: readonly AgentIntegrationTargetV1[],
): readonly ScaffoldEntryResultV1[] {
  const root = resolve(repoRoot);
  const unique = [...new Set(targets)];
  const results: ScaffoldEntryResultV1[] = [];
  for (const target of unique) {
    const spec = AGENT_SPECS[target];
    if (spec.kind === "json") {
      results.push(scaffoldSingleJsonAgentV1(root, target, spec));
    } else {
      results.push(scaffoldCodexAgentV1(root, spec));
    }
  }
  return results;
}

/**
 * Scaffolds version-controlled `.githooks/pre-commit` and `.githooks/pre-push` scripts without
 * overwriting existing hook files or `.git/hooks`.
 */
export function scaffoldGitHooksV1(repoRoot: string): ScaffoldHooksResultV1 {
  const root = resolve(repoRoot);
  const hooksDir = ensureContainedPhysicalDirV1(root, [".githooks"], true)!;
  const defs = [
    { name: "pre-commit", relPath: ".githooks/pre-commit", content: PRE_COMMIT_HOOK },
    { name: "pre-push", relPath: ".githooks/pre-push", content: PRE_PUSH_HOOK },
  ] as const;

  const files: ScaffoldEntryResultV1[] = [];
  for (const def of defs) {
    const absPath = join(hooksDir, def.name);
    const existing = readSafeExistingRegularTextV1(absPath, def.relPath);
    if (existing !== null) {
      files.push({ target: def.name, path: def.relPath, status: "kept" });
      continue;
    }
    writeAtomicScaffoldFileV1(absPath, def.content, 0o755);
    files.push({ target: def.name, path: def.relPath, status: "created" });
  }

  return {
    files,
    activation_command: "git config core.hooksPath .githooks",
  };
}

/**
 * Scaffolds `.github/workflows/ascout-verify.yml` with pinned official action SHAs and least
 * privilege (`contents: read`), keeping any pre-existing workflow untouched.
 */
export function scaffoldCiWorkflowV1(repoRoot: string): ScaffoldEntryResultV1 {
  const root = resolve(repoRoot);
  const wfDir = ensureContainedPhysicalDirV1(root, [".github", "workflows"], true)!;
  const relPath = ".github/workflows/ascout-verify.yml";
  const absPath = join(wfDir, "ascout-verify.yml");
  const existing = readSafeExistingRegularTextV1(absPath, relPath);
  if (existing !== null) {
    return { target: "ci", path: relPath, status: "kept" };
  }
  writeAtomicScaffoldFileV1(absPath, CI_VERIFY_WORKFLOW);
  return { target: "ci", path: relPath, status: "created" };
}
