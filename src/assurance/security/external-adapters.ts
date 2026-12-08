import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isAbsolute, posix, relative, resolve } from "node:path";

import { canonicalRepositoryRoot } from "../../discovery.js";
import { trustedCommandExecutable } from "../../git.js";
import { escapeTerminalText } from "../../terminal-text.js";

export type ExternalToolIdV1 =
  | "gitleaks"
  | "semgrep"
  | "trivy"
  | "osv-scanner"
  | "ruff"
  | "bandit"
  | "gosec"
  | "clippy"
  | "biome"
  | "eslint";

export type ExternalAdapterStatusV1 = "EXECUTED" | "NOT_INSTALLED" | "TIMED_OUT" | "EXEC_FAILED" | "INVALID_OUTPUT";

export interface NormalizedExternalFindingV1 {
  readonly tool_id: string;
  readonly rule_id: string;
  readonly severity: "critical" | "high" | "medium" | "low";
  readonly path: string;
  readonly line: number;
  readonly message: string;
  readonly fingerprint: string;
  readonly source_format: "sarif_2_1_0";
}

export interface SarifParseResultV1 {
  readonly valid: boolean;
  readonly findings: readonly NormalizedExternalFindingV1[];
  readonly rejected_count: number;
  readonly error?: string;
}

export interface ExternalAdapterRunResultV1 {
  readonly tool_id: ExternalToolIdV1;
  readonly status: ExternalAdapterStatusV1;
  readonly executable_path: string | null;
  readonly findings: readonly NormalizedExternalFindingV1[];
  readonly rejected_findings_count: number;
  readonly duration_ms: number;
  readonly limitation: string | null;
}

interface ExternalToolSpecV1 {
  readonly command: string;
  readonly sarifArgs: readonly string[];
  readonly outputFormat?: "cargo_json";
}

const TOOL_SPECS_V1: Readonly<Record<ExternalToolIdV1, ExternalToolSpecV1>> = {
  gitleaks: { command: "gitleaks", sarifArgs: ["detect", "--no-git", "--report-format", "sarif", "--report-path", "-"] },
  semgrep: { command: "semgrep", sarifArgs: ["scan", "--sarif", "--no-git-ignore", "--quiet", "."] },
  trivy: { command: "trivy", sarifArgs: ["fs", "--format", "sarif", "--quiet", "."] },
  "osv-scanner": { command: "osv-scanner", sarifArgs: ["scan", "--format", "sarif", "."] },
  ruff: { command: "ruff", sarifArgs: ["check", "--output-format", "sarif", "."] },
  bandit: { command: "bandit", sarifArgs: ["-r", ".", "-f", "sarif", "-q"] },
  gosec: { command: "gosec", sarifArgs: ["-fmt=sarif", "./..."] },
  clippy: { command: "cargo", sarifArgs: ["clippy", "--message-format=json"], outputFormat: "cargo_json" },
  biome: { command: "biome", sarifArgs: ["check", "--reporter=sarif", "."] },
  eslint: { command: "eslint", sarifArgs: ["--format", "sarif", "."] },
};

const CONTROL_OR_BIDI_RE = /[\p{Cc}\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const WIN_DRIVE_OR_UNC_RE = /^(?:[A-Za-z]:|[\\/]{2})/u;
const ADAPTER_DEFAULT_TIMEOUT_MS = 30_000;
const ADAPTER_DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_FINDINGS = 1_000;

function sanitizedAdapterEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (
      upper.startsWith("GIT_") ||
      upper.startsWith("DYLD_") ||
      upper === "NODE_OPTIONS" ||
      upper === "LD_PRELOAD" ||
      upper === "LD_LIBRARY_PATH" ||
      upper === "BASH_ENV" ||
      upper === "ENV" ||
      upper === "PYTHONSTARTUP"
    ) {
      continue;
    }
    env[k] = v;
  }
  return env;
}

function normalizeContainedSarifPath(rawUri: unknown, canonicalRoot: string): string | null {
  if (typeof rawUri !== "string") return null;
  let candidate = rawUri.trim();
  if (candidate.length === 0 || CONTROL_OR_BIDI_RE.test(candidate)) return null;

  if (candidate.toLowerCase().startsWith("file://")) {
    let stripped = candidate.slice(7);
    if (/^\/[A-Za-z]:/u.test(stripped)) stripped = stripped.slice(1);
    try {
      candidate = decodeURIComponent(stripped);
    } catch {
      return null;
    }
    if (CONTROL_OR_BIDI_RE.test(candidate)) return null;
  }

  if (WIN_DRIVE_OR_UNC_RE.test(candidate) && !isAbsolute(candidate)) return null;
  if (isAbsolute(candidate)) {
    const resolved = resolve(candidate).replace(/\\/gu, "/");
    const rootPosix = canonicalRoot.replace(/\\/gu, "/");
    const rel = relative(rootPosix, resolved).replace(/\\/gu, "/");
    if (rel === "" || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return null;
    return rel;
  }

  const normalized = posix.normalize(candidate.replace(/\\/gu, "/").replace(/^\.\//u, ""));
  if (normalized === "" || normalized === "." || normalized === ".." || normalized.startsWith("../") || normalized.startsWith("/")) {
    return null;
  }
  return normalized;
}

function mapSarifSeverity(level: unknown): NormalizedExternalFindingV1["severity"] {
  if (level === "error") return "high";
  if (level === "note" || level === "none") return "low";
  return "medium";
}

/**
 * Parses and validates SARIF 2.1.0 tool output into normalized Ascout external findings,
 * rejecting path traversal, outside-root paths, BiDi/control smuggling, and count overflow.
 */
export function parseSarif210ToExternalFindingsV1(
  rawJson: string,
  repoRoot: string,
  toolId: string,
  options: { readonly maxFindings?: number } = {},
): SarifParseResultV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { valid: false, findings: [], rejected_count: 0, error: "External tool emitted invalid JSON." };
  }
  if (typeof parsed !== "object" || parsed === null || (parsed as { version?: unknown }).version !== "2.1.0") {
    return { valid: false, findings: [], rejected_count: 0, error: "Payload is not a valid SARIF 2.1.0 document." };
  }
  const runs = (parsed as { runs?: unknown }).runs;
  if (!Array.isArray(runs)) {
    return { valid: false, findings: [], rejected_count: 0, error: "SARIF 2.1.0 document is missing 'runs' array." };
  }

  const maxFindings = options.maxFindings ?? DEFAULT_MAX_FINDINGS;
  const canonicalRoot = canonicalRepositoryRoot(repoRoot);
  const findings: NormalizedExternalFindingV1[] = [];
  let rejectedCount = 0;

  for (const runRaw of runs) {
    if (typeof runRaw !== "object" || runRaw === null) continue;
    const run = runRaw as {
      readonly results?: unknown;
      readonly tool?: { readonly driver?: { readonly rules?: readonly { readonly id?: unknown; readonly defaultConfiguration?: { readonly level?: unknown } }[] } };
    };
    if (!Array.isArray(run.results)) continue;
    const ruleLevels = new Map<string, unknown>();
    for (const ruleDef of run.tool?.driver?.rules ?? []) {
      if (typeof ruleDef.id === "string" && ruleDef.defaultConfiguration?.level !== undefined) {
        ruleLevels.set(ruleDef.id, ruleDef.defaultConfiguration.level);
      }
    }

    for (const resRaw of run.results) {
      if (findings.length >= maxFindings) {
        rejectedCount += 1;
        continue;
      }
      if (typeof resRaw !== "object" || resRaw === null) {
        rejectedCount += 1;
        continue;
      }
      const res = resRaw as {
        readonly ruleId?: unknown;
        readonly level?: unknown;
        readonly message?: { readonly text?: unknown };
        readonly locations?: readonly {
          readonly physicalLocation?: {
            readonly artifactLocation?: { readonly uri?: unknown };
            readonly region?: { readonly startLine?: unknown };
          };
        }[];
      };
      if (typeof res.ruleId !== "string" || res.ruleId.trim().length === 0 || CONTROL_OR_BIDI_RE.test(res.ruleId)) {
        rejectedCount += 1;
        continue;
      }
      const loc = res.locations?.[0]?.physicalLocation;
      const safePath = normalizeContainedSarifPath(loc?.artifactLocation?.uri, canonicalRoot);
      const rawLine = loc?.region?.startLine ?? 1;
      if (safePath === null || typeof rawLine !== "number" || !Number.isInteger(rawLine) || rawLine < 1) {
        rejectedCount += 1;
        continue;
      }
      const rawMsg = typeof res.message?.text === "string" ? res.message.text : res.ruleId;
      const safeMessage = escapeTerminalText(rawMsg).slice(0, 400);
      const fingerprint = createHash("sha256")
        .update(`${toolId}\0${res.ruleId}\0${safePath}\0${rawLine}`, "utf8")
        .digest("hex");
      findings.push({
        tool_id: toolId,
        rule_id: res.ruleId,
        severity: mapSarifSeverity(res.level ?? ruleLevels.get(res.ruleId)),
        path: safePath,
        line: rawLine,
        message: safeMessage,
        fingerprint,
        source_format: "sarif_2_1_0",
      });
    }
  }

  return { valid: true, findings, rejected_count: rejectedCount };
}

function parseCargoClippyJsonToExternalFindingsV1(
  rawNdjson: string,
  canonicalRoot: string,
  toolId: string,
  maxFindings: number,
): SarifParseResultV1 {
  const lines = rawNdjson.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    return { valid: false, findings: [], rejected_count: 0, error: "Cargo clippy emitted empty output." };
  }
  const findings: NormalizedExternalFindingV1[] = [];
  let rejectedCount = 0;

  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { valid: false, findings: [], rejected_count: 0, error: "Cargo clippy emitted invalid JSON line." };
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const obj = parsed as {
      readonly reason?: unknown;
      readonly message?: {
        readonly code?: { readonly code?: unknown } | null;
        readonly level?: unknown;
        readonly message?: unknown;
        readonly spans?: readonly { readonly file_name?: unknown; readonly line_start?: unknown }[];
      };
    };
    if (obj.reason !== "compiler-message" || typeof obj.message !== "object" || obj.message === null) continue;
    const ruleId = obj.message.code?.code;
    if (typeof ruleId !== "string" || CONTROL_OR_BIDI_RE.test(ruleId)) {
      rejectedCount += 1;
      continue;
    }
    const span = obj.message.spans?.[0];
    const safePath = normalizeContainedSarifPath(span?.file_name, canonicalRoot);
    const lineNo = span?.line_start;
    if (safePath === null || typeof lineNo !== "number" || !Number.isInteger(lineNo) || lineNo < 1 || findings.length >= maxFindings) {
      rejectedCount += 1;
      continue;
    }
    const msg = typeof obj.message.message === "string" ? obj.message.message : ruleId;
    findings.push({
      tool_id: toolId,
      rule_id: ruleId,
      severity: mapSarifSeverity(obj.message.level === "error" ? "error" : "warning"),
      path: safePath,
      line: lineNo,
      message: escapeTerminalText(msg).slice(0, 400),
      fingerprint: createHash("sha256").update(`${toolId}\0${ruleId}\0${safePath}\0${lineNo}`, "utf8").digest("hex"),
      source_format: "sarif_2_1_0",
    });
  }
  return { valid: true, findings, rejected_count: rejectedCount };
}

/**
 * Discovers an installed external analyzer binary strictly outside the repository root using
 * trusted PATH verification (`trustedCommandExecutable`).
 */
export function discoverExternalToolV1(
  repoRoot: string,
  toolId: ExternalToolIdV1,
  resolveExec: (root: string, command: string) => string | null = trustedCommandExecutable,
): string | null {
  return resolveExec(repoRoot, TOOL_SPECS_V1[toolId].command);
}

/**
 * Runs an optional external SARIF analyzer out-of-process with fixed arguments, sanitized env,
 * timeouts, and honest unavailable/timeout/invalid-output status reporting.
 */
export function runOptionalExternalAdapterV1(
  repoRoot: string,
  toolId: ExternalToolIdV1,
  options: {
    readonly timeoutMs?: number;
    readonly maxBuffer?: number;
    readonly maxFindings?: number;
    readonly resolveExec?: (root: string, command: string) => string | null;
    readonly runProcess?: (
      executable: string,
      args: readonly string[],
      cwd: string,
    ) => { readonly status: number | null; readonly stdout: string; readonly timedOut?: boolean; readonly execError?: string };
  } = {},
): ExternalAdapterRunResultV1 {
  const started = Date.now();
  const canonicalRoot = canonicalRepositoryRoot(repoRoot);
  const spec = TOOL_SPECS_V1[toolId];
  const executable = discoverExternalToolV1(canonicalRoot, toolId, options.resolveExec);

  if (executable === null) {
    return {
      tool_id: toolId,
      status: "NOT_INSTALLED",
      executable_path: null,
      findings: [],
      rejected_findings_count: 0,
      duration_ms: Date.now() - started,
      limitation: `Optional external tool '${spec.command}' is not installed on trusted PATH.`,
    };
  }

  const execRes = (
    options.runProcess ??
    ((bin, args, cwd) => {
      const proc = spawnSync(bin, args, {
        cwd,
        env: sanitizedAdapterEnv(),
        encoding: "utf8",
        timeout: options.timeoutMs ?? ADAPTER_DEFAULT_TIMEOUT_MS,
        maxBuffer: options.maxBuffer ?? ADAPTER_DEFAULT_MAX_BUFFER_BYTES,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: false,
      });
      const errCode = (proc.error as NodeJS.ErrnoException | undefined)?.code;
      return {
        status: proc.status,
        stdout: typeof proc.stdout === "string" ? proc.stdout : "",
        timedOut: errCode === "ETIMEDOUT",
        ...(errCode !== undefined && errCode !== "ETIMEDOUT" ? { execError: errCode } : {}),
      };
    })
  )(executable, spec.sarifArgs, canonicalRoot);

  if (execRes.timedOut === true) {
    return {
      tool_id: toolId,
      status: "TIMED_OUT",
      executable_path: executable,
      findings: [],
      rejected_findings_count: 0,
      duration_ms: Date.now() - started,
      limitation: `External tool '${spec.command}' timed out before completing SARIF output.`,
    };
  }
  if (execRes.execError !== undefined) {
    return {
      tool_id: toolId,
      status: "EXEC_FAILED",
      executable_path: executable,
      findings: [],
      rejected_findings_count: 0,
      duration_ms: Date.now() - started,
      limitation: `External tool '${spec.command}' failed to spawn (${execRes.execError}).`,
    };
  }

  const parsed =
    spec.outputFormat === "cargo_json"
      ? parseCargoClippyJsonToExternalFindingsV1(
          execRes.stdout,
          canonicalRoot,
          toolId,
          options.maxFindings ?? DEFAULT_MAX_FINDINGS,
        )
      : parseSarif210ToExternalFindingsV1(
          execRes.stdout,
          canonicalRoot,
          toolId,
          options.maxFindings === undefined ? {} : { maxFindings: options.maxFindings },
        );
  if (!parsed.valid) {
    const failed = execRes.status !== 0 && execRes.status !== null;
    return {
      tool_id: toolId,
      status: failed ? "EXEC_FAILED" : "INVALID_OUTPUT",
      executable_path: executable,
      findings: [],
      rejected_findings_count: 0,
      duration_ms: Date.now() - started,
      limitation: failed
        ? `External tool '${spec.command}' exited with status ${execRes.status} without valid SARIF output.`
        : parsed.error!,
    };
  }

  return {
    tool_id: toolId,
    status: "EXECUTED",
    executable_path: executable,
    findings: parsed.findings,
    rejected_findings_count: parsed.rejected_count,
    duration_ms: Date.now() - started,
    limitation: null,
  };
}
