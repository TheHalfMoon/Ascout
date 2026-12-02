import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

import { redactSecretMarkers } from "../browser/secret-markers.js";
import { composeSourceState, decideTaskAdmission } from "../check.js";
import { canonicalRepositoryRoot } from "../discovery.js";
import { readBoundedRegularFileV1, redactEvidenceTextV1, sha256HexV1 } from "../evidence/cas-store.js";
import { recordEvidenceV1, type EvidenceSourceIdentityV1 } from "../evidence/manifest.js";
import {
  readUntrackedIgnoredPaths,
  readWorkingTreeComparison,
  refuseUnsupportedRepository,
} from "../git.js";
import { acquireRunLock, RunLockError, type RunLockHandle } from "../lock.js";
import { runProcess, type ProcessRunRequest, type ProcessRunResult } from "../process.js";
import type { SourceStateV1 } from "../receipt/model.js";
import { selectedSecretValues } from "../redact.js";
import { escapeTerminalText } from "../terminal-text.js";
import { ASCOUT_PACKAGE_VERSION } from "../version.js";

export const RUNTIME_REPORT_SCHEMA_VERSION = 1 as const;
export const DEFAULT_RUNTIME_CONFIG_PATH = "ascout.runtime.json" as const;

const MAX_RUNTIME_CONFIG_BYTES = 256 * 1024;
const MAX_COMMAND_ARGS = 64;
const MAX_PROBES = 32;
const MAX_ERROR_PATTERNS = 32;
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
const DEFAULT_RUN_TIMEOUT_MS = 10_000;
const MAX_RUN_TIMEOUT_MS = 120_000;
const READINESS_POLL_INTERVAL_MS = 25;
const MAX_PREVIEW_CHARS = 2048;
const MAX_BODY_SNIFF_CHARS = 64 * 1024;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export interface RuntimeProbeConfigV1 {
  readonly id?: string;
  readonly url: string;
  readonly method?: "GET" | "HEAD";
  readonly expected_status?: number;
  readonly expected_substring?: string;
  readonly max_latency_ms?: number;
  readonly timeout_ms?: number;
}

export interface RuntimeConfigV1 {
  readonly version: 1;
  readonly command: readonly string[];
  readonly readiness_url?: string;
  readonly startup_timeout_ms?: number;
  readonly timeout_ms?: number;
  readonly expected_exit_code?: number;
  readonly probes?: readonly RuntimeProbeConfigV1[];
  readonly error_patterns?: readonly string[];
  readonly restart_check?: boolean;
}

export interface RuntimeProbeResultV1 {
  readonly id: string;
  readonly url: string;
  readonly method: "GET" | "HEAD";
  readonly status: "PASS" | "FAIL";
  readonly http_status: number | null;
  readonly latency_ms: number;
  readonly reason_code: string;
  readonly detail: string;
}

export interface RuntimeProcessMetricsV1 {
  readonly rss_bytes: number;
  readonly cpu_user_us: number;
  readonly cpu_system_us: number;
  readonly source: "sampled" | "unavailable";
}

export interface RuntimeReportV1 {
  readonly schema_version: typeof RUNTIME_REPORT_SCHEMA_VERSION;
  readonly kind: "runtime";
  readonly ascout_version: string;
  readonly config_path: string;
  readonly command_surface_changed: boolean;
  readonly execution_admission: "normal" | "explicit_changed_surface_override";
  readonly outcome: "COMPLETE" | "FINDINGS" | "INCOMPLETE" | "SOURCE_DRIFT";
  readonly exit_code: 0 | 1 | 3 | 4;
  readonly reason_code: string;
  readonly reason_text: string;
  readonly source_identity: string;
  readonly cleanup_complete: boolean;
  readonly startup_ms: number;
  readonly duration_ms: number;
  readonly restart_verified: boolean | null;
  readonly matched_error_patterns: readonly string[];
  readonly metrics: RuntimeProcessMetricsV1 | null;
  readonly probes: readonly RuntimeProbeResultV1[];
  readonly stdout_preview: string;
  readonly stderr_preview: string;
  readonly evidence_id?: string;
}

export type RuntimeRunOutcomeV1 =
  | { readonly kind: "report"; readonly report: RuntimeReportV1 }
  | { readonly kind: "refused"; readonly reason_code: string; readonly reason_text: string };

export type RuntimeConfigLoadResultV1 =
  | { readonly kind: "ok"; readonly configPathRel: string; readonly configSha256: string; readonly config: RuntimeConfigV1 }
  | { readonly kind: "missing"; readonly configPathRel: string }
  | { readonly kind: "error"; readonly message: string };

export interface RunRuntimeSuiteOptionsV1 {
  readonly configSha256?: string;
  readonly allowChangedCommandSurface?: boolean;
  readonly cleanEnv?: boolean;
  readonly record?: boolean;
  readonly taskEnvironment?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly readSourceState?: (repoRoot: string) => SourceStateV1;
  readonly executeProcess?: (request: ProcessRunRequest) => Promise<ProcessRunResult>;
  readonly fetchFn?: typeof fetch;
  readonly sampleProcessMetrics?: () => RuntimeProcessMetricsV1;
  readonly acquireLock?: (repoRoot: string) => Promise<RunLockHandle>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isContainedRepoPath(canonicalRoot: string, candidate: string): boolean {
  const rel = relative(canonicalRoot, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isRestrictedInternalPath(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    lower === ".ascout" ||
    lower.startsWith(".ascout/") ||
    lower === ".git" ||
    lower.startsWith(".git/")
  );
}

function sanitizeTextV1(
  raw: string,
  secrets: readonly string[],
  maxChars: number,
  repoRoot?: string,
): string {
  const red = redactEvidenceTextV1(
    redactSecretMarkers(raw),
    secrets,
    repoRoot === undefined ? undefined : { repoRoot },
  ).text;
  const cleaned = red
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/gu, " ")
    .trim();
  return cleaned.length > maxChars ? cleaned.slice(0, maxChars) : cleaned;
}

/**
 * Validates that a runtime probe/readiness URL uses HTTP(S) without embedded credentials
 * and targets a loopback host (`127.0.0.1`, `::1`, or `localhost`).
 */
export function validateLoopbackHttpUrlV1(
  rawUrl: string,
): { readonly ok: true; readonly normalized: string } | { readonly ok: false; readonly message: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, message: `Invalid URL: ${rawUrl}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: `Unsupported protocol for runtime probe (${parsed.protocol}); use http: or https:.` };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, message: "Embedded credentials are not allowed in runtime probe URLs." };
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return {
      ok: false,
      message: `Refusing non-loopback runtime URL (${parsed.hostname}); only loopback hosts are permitted.`,
    };
  }
  return { ok: true, normalized: parsed.toString() };
}

function parseBoundedIntV1(value: unknown, min: number, max: number): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
}

function validateProbeConfigV1(
  raw: unknown,
  index: number,
): { readonly ok: true; readonly probe: RuntimeProbeConfigV1 } | { readonly ok: false; readonly message: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, message: `probes[${index}] must be a JSON object.` };
  }
  if (typeof raw.url !== "string") {
    return { ok: false, message: `probes[${index}].url must be a string.` };
  }
  const urlCheck = validateLoopbackHttpUrlV1(raw.url);
  if (!urlCheck.ok) {
    return { ok: false, message: `probes[${index}]: ${urlCheck.message}` };
  }
  let method: "GET" | "HEAD" | undefined;
  if (raw.method !== undefined) {
    if (raw.method !== "GET" && raw.method !== "HEAD") {
      return { ok: false, message: `probes[${index}].method must be GET or HEAD.` };
    }
    method = raw.method;
  }
  let expectedStatus: number | undefined;
  if (raw.expected_status !== undefined) {
    const parsed = parseBoundedIntV1(raw.expected_status, 100, 599);
    if (parsed === null) {
      return { ok: false, message: `probes[${index}].expected_status must be an HTTP status (100-599).` };
    }
    expectedStatus = parsed;
  }
  let expectedSubstring: string | undefined;
  if (raw.expected_substring !== undefined) {
    if (typeof raw.expected_substring !== "string" || raw.expected_substring.length === 0) {
      return { ok: false, message: `probes[${index}].expected_substring must be a non-empty string.` };
    }
    expectedSubstring = raw.expected_substring;
  }
  let maxLatencyMs: number | undefined;
  if (raw.max_latency_ms !== undefined) {
    const parsed = parseBoundedIntV1(raw.max_latency_ms, 1, MAX_RUN_TIMEOUT_MS);
    if (parsed === null) {
      return { ok: false, message: `probes[${index}].max_latency_ms must be 1..${MAX_RUN_TIMEOUT_MS}.` };
    }
    maxLatencyMs = parsed;
  }
  let timeoutMs: number | undefined;
  if (raw.timeout_ms !== undefined) {
    const parsed = parseBoundedIntV1(raw.timeout_ms, 1, MAX_RUN_TIMEOUT_MS);
    if (parsed === null) {
      return { ok: false, message: `probes[${index}].timeout_ms must be 1..${MAX_RUN_TIMEOUT_MS}.` };
    }
    timeoutMs = parsed;
  }
  const id = typeof raw.id === "string" && raw.id.trim() !== "" ? raw.id.trim() : `probe-${index + 1}`;
  return {
    ok: true,
    probe: {
      id,
      url: urlCheck.normalized,
      ...(method === undefined ? {} : { method }),
      ...(expectedStatus === undefined ? {} : { expected_status: expectedStatus }),
      ...(expectedSubstring === undefined ? {} : { expected_substring: expectedSubstring }),
      ...(maxLatencyMs === undefined ? {} : { max_latency_ms: maxLatencyMs }),
      ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
    },
  };
}

type ContainedRepoFileResultV1 =
  | { readonly kind: "ok"; readonly lexicalRel: string; readonly realAbs: string; readonly realRel: string }
  | { readonly kind: "missing"; readonly lexicalRel: string }
  | { readonly kind: "error"; readonly message: string };

function verifyExistingRealContainment(
  canonicalRoot: string,
  targetAbs: string,
  lexicalRel: string,
  label: string,
): { readonly ok: true; readonly realAbs: string; readonly realRel: string } | { readonly ok: false; readonly message: string } {
  let realAbs: string;
  try {
    realAbs = realpathSync.native(targetAbs);
  } catch {
    return { ok: false, message: `Unable to resolve ${label} path: ${lexicalRel}` };
  }
  if (!isContainedRepoPath(canonicalRoot, realAbs)) {
    return { ok: false, message: `${label} resolves outside the repository: ${lexicalRel}` };
  }
  const realRel = relative(canonicalRoot, realAbs).replace(/\\/gu, "/");
  if (isRestrictedInternalPath(realRel)) {
    return { ok: false, message: `${label} resolves inside restricted internal directory: ${lexicalRel}` };
  }
  return { ok: true, realAbs, realRel };
}

function resolveContainedRepoFile(
  canonicalRoot: string,
  rawPath: string,
  label: string,
): ContainedRepoFileResultV1 {
  if (rawPath.length === 0 || rawPath.includes("\0") || isAbsolute(rawPath) || /^[A-Za-z]:/u.test(rawPath)) {
    return { kind: "error", message: `${label} path must be repository-relative: ${rawPath}` };
  }
  const lexicalRel = rawPath.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "");
  if (lexicalRel.split("/").some((seg) => /^(?:\.\.?|)$/u.test(seg) || /^[A-Za-z]:/u.test(seg))) {
    return { kind: "error", message: `${label} path contains invalid segment: ${rawPath}` };
  }
  if (isRestrictedInternalPath(lexicalRel)) {
    return { kind: "error", message: `${label} path must not reside inside .ascout/ or .git/: ${lexicalRel}` };
  }

  const candidateAbs = resolve(canonicalRoot, lexicalRel);
  if (lstatSync(candidateAbs, { bigint: true, throwIfNoEntry: false }) === undefined) {
    let ancestor = dirname(candidateAbs);
    while (ancestor !== canonicalRoot && lstatSync(ancestor, { bigint: true, throwIfNoEntry: false }) === undefined) {
      ancestor = dirname(ancestor);
    }
    if (ancestor !== canonicalRoot) {
      const checked = verifyExistingRealContainment(canonicalRoot, ancestor, lexicalRel, label);
      if (!checked.ok) {
        return { kind: "error", message: checked.message };
      }
    }
    return { kind: "missing", lexicalRel };
  }

  const resolved = verifyExistingRealContainment(canonicalRoot, candidateAbs, lexicalRel, label);
  if (!resolved.ok) {
    return { kind: "error", message: resolved.message };
  }
  return { kind: "ok", lexicalRel, realAbs: resolved.realAbs, realRel: resolved.realRel };
}

/**
 * Resolves a repository-contained runtime configuration path, rejecting absolute escapes,
 * traversal segments, symlinks/junctions leaving the repository, and `.ascout/` internal paths.
 */
export function loadRuntimeConfigV1(repoRoot: string, rawPath: string): RuntimeConfigLoadResultV1 {
  const canonicalRoot = canonicalRepositoryRoot(repoRoot);
  const resolved = resolveContainedRepoFile(canonicalRoot, rawPath, "Runtime config");
  if (resolved.kind === "error") {
    return resolved;
  }
  if (resolved.kind === "missing") {
    return { kind: "missing", configPathRel: resolved.lexicalRel };
  }

  const { realAbs, realRel } = resolved;
  const read = readBoundedRegularFileV1(realAbs, MAX_RUNTIME_CONFIG_BYTES);
  if (read.kind !== "ok") {
    return { kind: "error", message: `Runtime config could not be read (${read.kind}): ${realRel}` };
  }
  const configSha256 = sha256HexV1(read.bytes);

  let parsed: unknown;
  try {
    parsed = JSON.parse(read.bytes.toString("utf8"));
  } catch {
    return { kind: "error", message: `Malformed JSON in runtime config: ${realRel}` };
  }
  if (!isPlainRecord(parsed) || parsed.version !== 1) {
    return { kind: "error", message: "Runtime config must be a JSON object with version: 1." };
  }
  if (
    !Array.isArray(parsed.command) ||
    parsed.command.length === 0 ||
    parsed.command.length > MAX_COMMAND_ARGS ||
    parsed.command.some((part) => typeof part !== "string" || part.length === 0 || part.includes("\0"))
  ) {
    return {
      kind: "error",
      message: `Runtime config command must contain 1..${MAX_COMMAND_ARGS} non-empty NUL-free strings.`,
    };
  }
  const command = parsed.command as readonly string[];

  let readinessUrl: string | undefined;
  if (parsed.readiness_url !== undefined) {
    if (typeof parsed.readiness_url !== "string") {
      return { kind: "error", message: "Runtime config readiness_url must be a string." };
    }
    const urlCheck = validateLoopbackHttpUrlV1(parsed.readiness_url);
    if (!urlCheck.ok) {
      return { kind: "error", message: urlCheck.message };
    }
    readinessUrl = urlCheck.normalized;
  }

  let startupTimeoutMs: number | undefined;
  if (parsed.startup_timeout_ms !== undefined) {
    const val = parseBoundedIntV1(parsed.startup_timeout_ms, 1, MAX_RUN_TIMEOUT_MS);
    if (val === null) {
      return { kind: "error", message: `Runtime config startup_timeout_ms must be 1..${MAX_RUN_TIMEOUT_MS}.` };
    }
    startupTimeoutMs = val;
  }

  let timeoutMs: number | undefined;
  if (parsed.timeout_ms !== undefined) {
    const val = parseBoundedIntV1(parsed.timeout_ms, 1, MAX_RUN_TIMEOUT_MS);
    if (val === null) {
      return { kind: "error", message: `Runtime config timeout_ms must be 1..${MAX_RUN_TIMEOUT_MS}.` };
    }
    timeoutMs = val;
  }

  let expectedExitCode: number | undefined;
  if (parsed.expected_exit_code !== undefined) {
    const val = parseBoundedIntV1(parsed.expected_exit_code, 0, 255);
    if (val === null) {
      return { kind: "error", message: "Runtime config expected_exit_code must be an integer 0..255." };
    }
    expectedExitCode = val;
  }

  let probes: RuntimeProbeConfigV1[] | undefined;
  if (parsed.probes !== undefined) {
    if (!Array.isArray(parsed.probes) || parsed.probes.length > MAX_PROBES) {
      return { kind: "error", message: `Runtime config probes must have at most ${MAX_PROBES} entries.` };
    }
    probes = [];
    for (let i = 0; i < parsed.probes.length; i += 1) {
      const checked = validateProbeConfigV1(parsed.probes[i], i);
      if (!checked.ok) return { kind: "error", message: checked.message };
      probes.push(checked.probe);
    }
  }

  let errorPatterns: readonly string[] | undefined;
  if (parsed.error_patterns !== undefined) {
    if (
      !Array.isArray(parsed.error_patterns) ||
      parsed.error_patterns.length > MAX_ERROR_PATTERNS ||
      parsed.error_patterns.some((p) => typeof p !== "string" || p.length === 0)
    ) {
      return {
        kind: "error",
        message: `Runtime config error_patterns must contain at most ${MAX_ERROR_PATTERNS} non-empty strings.`,
      };
    }
    errorPatterns = parsed.error_patterns as readonly string[];
  }

  let restartCheck: boolean | undefined;
  if (parsed.restart_check !== undefined) {
    if (typeof parsed.restart_check !== "boolean") {
      return { kind: "error", message: "Runtime config restart_check must be a boolean." };
    }
    restartCheck = parsed.restart_check;
  }

  return {
    kind: "ok",
    configPathRel: realRel,
    configSha256,
    config: {
      version: 1,
      command,
      ...(readinessUrl === undefined ? {} : { readiness_url: readinessUrl }),
      ...(startupTimeoutMs === undefined ? {} : { startup_timeout_ms: startupTimeoutMs }),
      ...(timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }),
      ...(expectedExitCode === undefined ? {} : { expected_exit_code: expectedExitCode }),
      ...(probes === undefined ? {} : { probes }),
      ...(errorPatterns === undefined ? {} : { error_patterns: errorPatterns }),
      ...(restartCheck === undefined ? {} : { restart_check: restartCheck }),
    },
  };
}

function resolveContainedCommandSurface(
  canonicalRoot: string,
  commandFile: string,
):
  | { readonly ok: true; readonly repoRelPath: string | null; readonly realRelPath?: string }
  | { readonly ok: false; readonly message: string } {
  if (/^[A-Za-z]:/u.test(commandFile) && !isAbsolute(commandFile)) {
    return { ok: false, message: `Runtime command uses unsupported drive-relative path: ${commandFile}` };
  }
  if (isAbsolute(commandFile)) {
    if (isContainedRepoPath(canonicalRoot, commandFile)) {
      return resolveContainedCommandSurface(
        canonicalRoot,
        `./${relative(canonicalRoot, commandFile).replace(/\\/gu, "/")}`,
      );
    }
    if (lstatSync(commandFile, { bigint: true, throwIfNoEntry: false }) !== undefined) {
      let realCmd: string;
      try {
        realCmd = realpathSync.native(commandFile);
      } catch {
        return { ok: false, message: `Unable to resolve runtime command path: ${commandFile}` };
      }
      if (isContainedRepoPath(canonicalRoot, realCmd)) {
        const realRel = relative(canonicalRoot, realCmd).replace(/\\/gu, "/");
        if (isRestrictedInternalPath(realRel)) {
          return { ok: false, message: `Runtime command resolves inside .ascout/ or .git/: ${commandFile}` };
        }
        return { ok: true, repoRelPath: realRel };
      }
      if (realCmd === canonicalRoot) {
        return { ok: false, message: `Runtime command targets the repository root directory: ${commandFile}` };
      }
    }
    return { ok: true, repoRelPath: null };
  }
  if (/[/\\]/u.test(commandFile)) {
    const resolved = resolveContainedRepoFile(canonicalRoot, commandFile, "Runtime command");
    if (resolved.kind === "error") {
      return { ok: false, message: resolved.message };
    }
    if (resolved.kind === "missing") {
      return { ok: true, repoRelPath: resolved.lexicalRel };
    }
    return resolved.realRel === resolved.lexicalRel
      ? { ok: true, repoRelPath: resolved.lexicalRel }
      : { ok: true, repoRelPath: resolved.lexicalRel, realRelPath: resolved.realRel };
  }
  return { ok: true, repoRelPath: null };
}

function addSymlinkAncestorPrefixes(canonicalRoot: string, targetSet: Set<string>, relPath: string): void {
  const parts = relPath.split("/");
  for (let i = 1; i < parts.length; i += 1) {
    const prefix = parts.slice(0, i).join("/");
    if (lstatSync(resolve(canonicalRoot, prefix), { bigint: true, throwIfNoEntry: false })?.isSymbolicLink() === true) {
      targetSet.add(prefix);
    }
  }
}

function ignoreError(): undefined {
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

async function withScopedAbortDeadline<T>(
  timeoutMs: number,
  outerSignal: AbortSignal | undefined,
  action: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
  const onOuterAbort = (): void => controller.abort();
  if (outerSignal?.aborted === true) {
    controller.abort();
  } else {
    outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
  }
  try {
    return await action(controller.signal);
  } finally {
    clearTimeout(timer);
    outerSignal?.removeEventListener("abort", onOuterAbort);
  }
}

async function cancelBodyQuietly(body: ReadableStream<Uint8Array> | null): Promise<void> {
  try {
    await body?.cancel();
  } catch {
    // Ignore stream cancellation errors during bounded HTTP probe teardown.
  }
}

async function readBoundedResponseTextV1(response: Response, maxChars: number): Promise<string> {
  if (response.body === null) {
    return "";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let text = "";
  try {
    while (text.length < maxChars) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text.length > maxChars ? text.slice(0, maxChars) : text;
  } finally {
    await cancelBodyQuietly({ cancel: () => reader.cancel() } as unknown as ReadableStream<Uint8Array>);
  }
}

export async function executeHttpProbeV1(
  probe: RuntimeProbeConfigV1,
  fetchFn: typeof fetch = globalThis.fetch,
  outerSignal?: AbortSignal,
  sanitize?: { readonly repoRoot?: string; readonly secrets?: readonly string[] },
): Promise<RuntimeProbeResultV1> {
  const urlCheck = validateLoopbackHttpUrlV1(probe.url);
  const displayUrl = urlCheck.ok
    ? (() => {
        const u = new URL(urlCheck.normalized);
        return `${u.origin}${u.pathname}`;
      })()
    : probe.url;
  const safeUrl = sanitizeTextV1(displayUrl, sanitize?.secrets ?? [], MAX_PREVIEW_CHARS, sanitize?.repoRoot);
  const id =
    probe.id !== undefined && probe.id.trim() !== ""
      ? sanitizeTextV1(probe.id.trim(), sanitize?.secrets ?? [], 200, sanitize?.repoRoot)
      : safeUrl;
  const method = probe.method ?? "GET";
  const expectedStatus = probe.expected_status ?? 200;
  const timeoutMs = probe.timeout_ms ?? 5_000;
  if (!urlCheck.ok) {
    return {
      id,
      url: safeUrl,
      method,
      status: "FAIL",
      http_status: null,
      latency_ms: 0,
      reason_code: "PROBE_ERROR",
      detail: sanitizeTextV1(urlCheck.message, sanitize?.secrets ?? [], MAX_PREVIEW_CHARS, sanitize?.repoRoot),
    };
  }
  const startedAt = Date.now();

  return await withScopedAbortDeadline(timeoutMs, outerSignal, async (probeSignal) => {
    try {
      const response = await fetchFn(urlCheck.normalized, {
        method,
        redirect: "manual",
        signal: probeSignal,
      });
      const latencyMs = Date.now() - startedAt;
      if (response.status >= 300 && response.status < 400) {
        await cancelBodyQuietly(response.body);
        return {
          id,
          url: safeUrl,
          method,
          status: "FAIL",
          http_status: response.status,
          latency_ms: latencyMs,
          reason_code: "REDIRECT_BLOCKED",
          detail: `Probe rejected redirect HTTP ${response.status}`,
        };
      }
      if (response.status !== expectedStatus) {
        await cancelBodyQuietly(response.body);
        return {
          id,
          url: safeUrl,
          method,
          status: "FAIL",
          http_status: response.status,
          latency_ms: latencyMs,
          reason_code: "HTTP_STATUS_MISMATCH",
          detail: `Expected HTTP ${expectedStatus}, received ${response.status}`,
        };
      }
      if (probe.expected_substring !== undefined) {
        const text = await readBoundedResponseTextV1(response, MAX_BODY_SNIFF_CHARS);
        if (!text.includes(probe.expected_substring)) {
          return {
            id,
            url: safeUrl,
            method,
            status: "FAIL",
            http_status: response.status,
            latency_ms: latencyMs,
            reason_code: "RESPONSE_MISMATCH",
            detail: `Response body missing expected substring`,
          };
        }
      } else {
        await cancelBodyQuietly(response.body);
      }
      if (probe.max_latency_ms !== undefined && latencyMs > probe.max_latency_ms) {
        return {
          id,
          url: safeUrl,
          method,
          status: "FAIL",
          http_status: response.status,
          latency_ms: latencyMs,
          reason_code: "LATENCY_EXCEEDED",
          detail: `Probe latency ${latencyMs}ms exceeded max_latency_ms ${probe.max_latency_ms}ms`,
        };
      }
      return {
        id,
        url: safeUrl,
        method,
        status: "PASS",
        http_status: response.status,
        latency_ms: latencyMs,
        reason_code: "PROBE_PASSED",
        detail: `HTTP ${response.status} in ${latencyMs}ms`,
      };
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      return {
        id,
        url: safeUrl,
        method,
        status: "FAIL",
        http_status: null,
        latency_ms: latencyMs,
        reason_code: "PROBE_ERROR",
        detail:
          error instanceof Error
            ? sanitizeTextV1(error.message, sanitize?.secrets ?? [], MAX_PREVIEW_CHARS, sanitize?.repoRoot)
            : "probe request failed",
      };
    }
  });
}

interface SingleCycleResult {
  readonly outcome: "COMPLETE" | "FINDINGS" | "INCOMPLETE";
  readonly exit_code: 0 | 1 | 4;
  readonly reason_code: string;
  readonly reason_text: string;
  readonly cleanup_complete: boolean;
  readonly startup_ms: number;
  readonly matched_error_patterns: readonly string[];
  readonly metrics: RuntimeProcessMetricsV1 | null;
  readonly probes: readonly RuntimeProbeResultV1[];
  readonly stdout_preview: string;
  readonly stderr_preview: string;
}

function scanErrorPatterns(text: string, patterns: readonly string[]): readonly string[] {
  const matched = new Set<string>();
  for (const pattern of patterns) {
    if (text.includes(pattern)) matched.add(pattern);
  }
  return [...matched].sort();
}

async function runSingleRuntimeCycle(
  canonicalRoot: string,
  config: RuntimeConfigV1,
  options: {
    readonly executeProcess: (request: ProcessRunRequest) => Promise<ProcessRunResult>;
    readonly fetchFn: typeof fetch;
    readonly taskEnvironment?: NodeJS.ProcessEnv;
    readonly signal?: AbortSignal;
    readonly sampleProcessMetrics?: () => RuntimeProcessMetricsV1;
    readonly secrets: readonly string[];
  },
): Promise<SingleCycleResult> {
  const cycleAbort = new AbortController();
  const onOuterAbort = (): void => cycleAbort.abort();
  if (options.signal?.aborted === true) {
    cycleAbort.abort();
  } else {
    options.signal?.addEventListener("abort", onOuterAbort, { once: true });
  }

  const command = config.command;
  const runTimeoutMs = config.timeout_ms ?? DEFAULT_RUN_TIMEOUT_MS;
  const startupTimeoutMs = config.startup_timeout_ms ?? DEFAULT_STARTUP_TIMEOUT_MS;
  const expectedExit = config.expected_exit_code ?? 0;
  const errorPatterns = config.error_patterns ?? [];
  const startedAt = Date.now();

  try {
    const procPromise = options.executeProcess({
      file: command[0]!,
      argv: command.slice(1),
      cwd: canonicalRoot,
      resolve_bare_file_outside: canonicalRoot,
      require_tree_exit: true,
      signal: cycleAbort.signal,
      timeout_ms: runTimeoutMs,
      termination_grace_ms: 500,
      capture_cap_bytes: 64 * 1024,
      ...(options.taskEnvironment === undefined ? {} : { env: options.taskEnvironment }),
    });

    if (config.readiness_url === undefined) {
      const res = await procPromise;
      const combined = `${res.stdout.bytes.toString("utf8")}\n${res.stderr.bytes.toString("utf8")}`;
      const matched = scanErrorPatterns(combined, errorPatterns);
      const stdoutPreview = sanitizeTextV1(res.stdout.bytes.toString("utf8"), options.secrets, MAX_PREVIEW_CHARS, canonicalRoot);
      const stderrPreview = sanitizeTextV1(res.stderr.bytes.toString("utf8"), options.secrets, MAX_PREVIEW_CHARS, canonicalRoot);
      const metrics = options.sampleProcessMetrics?.() ?? null;

      if (res.timed_out || res.outcome !== "exited" || typeof res.exit_code !== "number") {
        return {
          outcome: "INCOMPLETE",
          exit_code: 4,
          reason_code: "RUNTIME_PROCESS_INCOMPLETE",
          reason_text: `Target command ended with outcome ${res.outcome} before completing cleanly.`,
          cleanup_complete: res.cleanup_complete,
          startup_ms: 0,
          matched_error_patterns: matched,
          metrics,
          probes: [],
          stdout_preview: stdoutPreview,
          stderr_preview: stderrPreview,
        };
      }
      if (res.exit_code !== expectedExit) {
        return {
          outcome: "FINDINGS",
          exit_code: 1,
          reason_code: "EXIT_CODE_MISMATCH",
          reason_text: `Target command exited with ${res.exit_code} instead of expected ${expectedExit}.`,
          cleanup_complete: res.cleanup_complete,
          startup_ms: 0,
          matched_error_patterns: matched,
          metrics,
          probes: [],
          stdout_preview: stdoutPreview,
          stderr_preview: stderrPreview,
        };
      }
      if (matched.length > 0) {
        return {
          outcome: "FINDINGS",
          exit_code: 1,
          reason_code: "LOG_ERROR_PATTERN",
          reason_text: sanitizeTextV1(
            `Runtime logs matched forbidden error pattern(s): ${matched.join(", ")}.`,
            options.secrets,
            400,
            canonicalRoot,
          ),
          cleanup_complete: res.cleanup_complete,
          startup_ms: 0,
          matched_error_patterns: matched.map((p) => sanitizeTextV1(p, options.secrets, 200, canonicalRoot)),
          metrics,
          probes: [],
          stdout_preview: stdoutPreview,
          stderr_preview: stderrPreview,
        };
      }
      return {
        outcome: "COMPLETE",
        exit_code: 0,
        reason_code: "RUNTIME_VERIFIED",
        reason_text: `Target command exited cleanly (${res.exit_code}).`,
        cleanup_complete: res.cleanup_complete,
        startup_ms: 0,
        matched_error_patterns: [],
        metrics,
        probes: [],
        stdout_preview: stdoutPreview,
        stderr_preview: stderrPreview,
      };
    }

    let earlyExit: ProcessRunResult | null = null;
    const processDone = procPromise.then((res) => {
      earlyExit = res;
      return res;
    });
    void processDone.catch(ignoreError);

    const stopProcess = (): void => {
      cycleAbort.abort();
    };

    try {
      const deadline = startedAt + startupTimeoutMs;
      let ready = false;
      while (Date.now() < deadline && !cycleAbort.signal.aborted && earlyExit === null) {
        const attemptRemaining = Math.max(1, deadline - Date.now());
        try {
          const resp = await withScopedAbortDeadline(
            Math.min(1000, attemptRemaining),
            cycleAbort.signal,
            async (readinessSignal) =>
              await Promise.race([
                options.fetchFn(config.readiness_url!, {
                  method: "GET",
                  redirect: "manual",
                  signal: readinessSignal,
                }),
                processDone.then(() => null),
              ]),
          );
          if (resp !== null) {
            await cancelBodyQuietly(resp.body);
            if (resp.status >= 200 && resp.status < 300) {
              ready = true;
              break;
            }
          }
        } catch {
          // Readiness polling retries until startup_timeout_ms expires.
        }
        if (earlyExit === null && !cycleAbort.signal.aborted && Date.now() < deadline) {
          await Promise.race([sleep(READINESS_POLL_INTERVAL_MS), processDone]);
        }
      }

      const startupMs = Date.now() - startedAt;
      if (!ready) {
        if (earlyExit !== null) {
          const res = earlyExit as ProcessRunResult;
          const stdoutPreview = sanitizeTextV1(res.stdout.bytes.toString("utf8"), options.secrets, MAX_PREVIEW_CHARS, canonicalRoot);
          const stderrPreview = sanitizeTextV1(res.stderr.bytes.toString("utf8"), options.secrets, MAX_PREVIEW_CHARS, canonicalRoot);
          const incomplete = res.outcome !== "exited";
          return {
            outcome: incomplete ? "INCOMPLETE" : "FINDINGS",
            exit_code: incomplete ? 4 : 1,
            reason_code: incomplete ? "RUNTIME_PROCESS_INCOMPLETE" : "STARTUP_EXITED_EARLY",
            reason_text: incomplete
              ? `Target service failed during startup (${res.outcome}).`
              : `Target service exited before becoming ready (${res.exit_code}).`,
            cleanup_complete: res.cleanup_complete,
            startup_ms: startupMs,
            matched_error_patterns: [],
            metrics: null,
            probes: [],
            stdout_preview: stdoutPreview,
            stderr_preview: stderrPreview,
          };
        }
        stopProcess();
        const stopped = await procPromise;
        const callerAborted = options.signal?.aborted === true;
        return {
          outcome: callerAborted ? "INCOMPLETE" : "FINDINGS",
          exit_code: callerAborted ? 4 : 1,
          reason_code: callerAborted ? "ABORTED" : "READINESS_TIMEOUT",
          reason_text: callerAborted
            ? "Runtime readiness verification aborted by caller."
            : `Readiness URL did not return 2xx within ${startupTimeoutMs}ms.`,
          cleanup_complete: stopped.cleanup_complete,
          startup_ms: startupMs,
          matched_error_patterns: [],
          metrics: null,
          probes: [],
          stdout_preview: sanitizeTextV1(stopped.stdout.bytes.toString("utf8"), options.secrets, MAX_PREVIEW_CHARS, canonicalRoot),
          stderr_preview: sanitizeTextV1(stopped.stderr.bytes.toString("utf8"), options.secrets, MAX_PREVIEW_CHARS, canonicalRoot),
        };
      }

      const probeResults: RuntimeProbeResultV1[] = [];
      for (const probe of config.probes ?? []) {
        probeResults.push(
          await executeHttpProbeV1(probe, options.fetchFn, cycleAbort.signal, {
            repoRoot: canonicalRoot,
            secrets: options.secrets,
          }),
        );
      }
      const metrics = options.sampleProcessMetrics?.() ?? {
        rss_bytes: 0,
        cpu_user_us: 0,
        cpu_system_us: 0,
        source: "unavailable",
      };

      const exitedBeforeShutdown = earlyExit !== null;
      stopProcess();
      const res = await procPromise;
      const combined = `${res.stdout.bytes.toString("utf8")}\n${res.stderr.bytes.toString("utf8")}`;
      const matched = scanErrorPatterns(combined, errorPatterns);
      const stdoutPreview = sanitizeTextV1(res.stdout.bytes.toString("utf8"), options.secrets, MAX_PREVIEW_CHARS, canonicalRoot);
      const stderrPreview = sanitizeTextV1(res.stderr.bytes.toString("utf8"), options.secrets, MAX_PREVIEW_CHARS, canonicalRoot);
      const failedProbe = probeResults.find((p) => p.status === "FAIL");

      if (options.signal?.aborted === true) {
        return {
          outcome: "INCOMPLETE",
          exit_code: 4,
          reason_code: "ABORTED",
          reason_text: "Runtime verification aborted by caller.",
          cleanup_complete: res.cleanup_complete,
          startup_ms: startupMs,
          matched_error_patterns: [],
          metrics,
          probes: probeResults,
          stdout_preview: stdoutPreview,
          stderr_preview: stderrPreview,
        };
      }

      if (
        exitedBeforeShutdown ||
        res.outcome === "tree_escape" ||
        res.outcome === "capture_limit" ||
        res.outcome === "error" ||
        res.outcome === "timed_out"
      ) {
        return {
          outcome: "FINDINGS",
          exit_code: 1,
          reason_code: exitedBeforeShutdown ? "SERVICE_EXITED_AFTER_READY" : "RUNTIME_BOUNDARY_VIOLATION",
          reason_text: exitedBeforeShutdown
            ? `Target service terminated unexpectedly after readiness (${res.outcome}, exit=${res.exit_code ?? "null"}).`
            : `Target service violated runtime execution boundary (${res.outcome}).`,
          cleanup_complete: res.cleanup_complete,
          startup_ms: startupMs,
          matched_error_patterns: matched.map((p) => sanitizeTextV1(p, options.secrets, 200, canonicalRoot)),
          metrics,
          probes: probeResults,
          stdout_preview: stdoutPreview,
          stderr_preview: stderrPreview,
        };
      }

      if (failedProbe !== undefined) {
        return {
          outcome: "FINDINGS",
          exit_code: 1,
          reason_code: failedProbe.reason_code,
          reason_text: sanitizeTextV1(
            `Runtime probe ${failedProbe.id} failed (${failedProbe.reason_code}): ${failedProbe.detail}`,
            options.secrets,
            400,
            canonicalRoot,
          ),
          cleanup_complete: res.cleanup_complete,
          startup_ms: startupMs,
          matched_error_patterns: matched.map((p) => sanitizeTextV1(p, options.secrets, 200, canonicalRoot)),
          metrics,
          probes: probeResults,
          stdout_preview: stdoutPreview,
          stderr_preview: stderrPreview,
        };
      }
      if (matched.length > 0) {
        return {
          outcome: "FINDINGS",
          exit_code: 1,
          reason_code: "LOG_ERROR_PATTERN",
          reason_text: sanitizeTextV1(
            `Runtime logs matched forbidden error pattern(s): ${matched.join(", ")}.`,
            options.secrets,
            400,
            canonicalRoot,
          ),
          cleanup_complete: res.cleanup_complete,
          startup_ms: startupMs,
          matched_error_patterns: matched.map((p) => sanitizeTextV1(p, options.secrets, 200, canonicalRoot)),
          metrics,
          probes: probeResults,
          stdout_preview: stdoutPreview,
          stderr_preview: stderrPreview,
        };
      }
      if (!res.cleanup_complete) {
        return {
          outcome: "FINDINGS",
          exit_code: 1,
          reason_code: "CLEANUP_INCOMPLETE",
          reason_text: "Runtime process tree did not terminate cleanly after verification.",
          cleanup_complete: false,
          startup_ms: startupMs,
          matched_error_patterns: [],
          metrics,
          probes: probeResults,
          stdout_preview: stdoutPreview,
          stderr_preview: stderrPreview,
        };
      }
      return {
        outcome: "COMPLETE",
        exit_code: 0,
        reason_code: "RUNTIME_VERIFIED",
        reason_text: `Service started in ${startupMs}ms and passed ${probeResults.length} runtime probe(s).`,
        cleanup_complete: true,
        startup_ms: startupMs,
        matched_error_patterns: [],
        metrics,
        probes: probeResults,
        stdout_preview: stdoutPreview,
        stderr_preview: stderrPreview,
      };
    } finally {
      stopProcess();
      await procPromise.catch(ignoreError);
    }
  } finally {
    options.signal?.removeEventListener("abort", onOuterAbort);
  }
}

/**
 * Executes `ascout runtime` under `.ascout/run.lock` with changed-command-surface admission,
 * loopback-only HTTP probing, bounded log capture, optional restart check, and source-drift checks.
 */
export async function runRuntimeSuiteV1(
  repoRoot: string,
  configPathRel: string,
  config: RuntimeConfigV1,
  options: RunRuntimeSuiteOptionsV1 = {},
): Promise<RuntimeRunOutcomeV1> {
  const canonicalRoot = canonicalRepositoryRoot(repoRoot);
  refuseUnsupportedRepository(canonicalRoot);

  const cfgCheck = resolveContainedRepoFile(canonicalRoot, configPathRel, "Runtime config");
  if (cfgCheck.kind === "error") {
    return {
      kind: "refused",
      reason_code: "INVALID_CONFIG_PATH",
      reason_text: cfgCheck.message,
    };
  }
  const normalizedCfgRel = cfgCheck.kind === "ok" ? cfgCheck.realRel : cfgCheck.lexicalRel;

  if (config.readiness_url !== undefined) {
    const rCheck = validateLoopbackHttpUrlV1(config.readiness_url);
    if (!rCheck.ok) {
      return { kind: "refused", reason_code: "INVALID_PROBE_URL", reason_text: rCheck.message };
    }
  }
  for (const probe of config.probes ?? []) {
    const pCheck = validateLoopbackHttpUrlV1(probe.url);
    if (!pCheck.ok) {
      return { kind: "refused", reason_code: "INVALID_PROBE_URL", reason_text: pCheck.message };
    }
  }

  const cmdCheck = resolveContainedCommandSurface(canonicalRoot, config.command[0]!);
  if (!cmdCheck.ok) {
    return { kind: "refused", reason_code: "COMMAND_OUTSIDE_REPO", reason_text: cmdCheck.message };
  }

  let lock: RunLockHandle;
  try {
    lock = await (options.acquireLock ?? acquireRunLock)(canonicalRoot);
  } catch (error) {
    if (error instanceof RunLockError) {
      return { kind: "refused", reason_code: error.code.toUpperCase(), reason_text: error.message };
    }
    throw error;
  }

  try {
    if (options.configSha256 !== undefined) {
      const reRead = cfgCheck.kind === "ok"
        ? readBoundedRegularFileV1(cfgCheck.realAbs, MAX_RUNTIME_CONFIG_BYTES)
        : undefined;
      if (reRead === undefined || reRead.kind !== "ok" || sha256HexV1(reRead.bytes) !== options.configSha256) {
        return {
          kind: "refused",
          reason_code: "CONFIG_DRIFT",
          reason_text: `Runtime config changed before run lock acquisition: ${normalizedCfgRel}`,
        };
      }
    }

    const readSource = options.readSourceState ?? composeSourceState;
    const startSource = readSource(canonicalRoot);
    const startEvidenceSource: EvidenceSourceIdentityV1 = {
      head_sha: startSource.head_sha,
      detached: startSource.detached,
      worktree_tree_digest: startSource.tree_digest,
      dirty: startSource.unstaged_changed_count > 0 || startSource.included_untracked_count > 0,
    };

    const comparison = readWorkingTreeComparison(canonicalRoot, startSource.head_sha);
    const authoritySet = new Set<string>([cfgCheck.lexicalRel]);
    addSymlinkAncestorPrefixes(canonicalRoot, authoritySet, cfgCheck.lexicalRel);
    if (cfgCheck.kind === "ok") authoritySet.add(cfgCheck.realRel);
    if (cmdCheck.repoRelPath !== null) {
      authoritySet.add(cmdCheck.repoRelPath);
      addSymlinkAncestorPrefixes(canonicalRoot, authoritySet, cmdCheck.repoRelPath);
    }
    if (cmdCheck.realRelPath !== undefined) authoritySet.add(cmdCheck.realRelPath);
    const authorityPaths = [...authoritySet].sort();
    const untrackedIgnored = new Set(readUntrackedIgnoredPaths(canonicalRoot, authorityPaths));
    const admission = decideTaskAdmission(
      "test",
      authorityPaths,
      comparison.changed_files,
      options.allowChangedCommandSurface === true,
      untrackedIgnored,
    );
    if (!admission.launchAllowed) {
      return {
        kind: "refused",
        reason_code: admission.refusal!.reasonCode,
        reason_text: admission.refusal!.reasonText,
      };
    }

    const secrets = selectedSecretValues(
      { ...process.env, ...options.taskEnvironment },
      {
        recognized_names: [],
        configured_names: [],
        minimum_value_bytes: 8,
      },
    );
    const sourceIdentity = `${startSource.head_sha}:${startSource.tree_digest}`;
    const runStartedAt = Date.now();

    const cycleOpts = {
      executeProcess: options.executeProcess ?? runProcess,
      fetchFn: options.fetchFn ?? globalThis.fetch,
      secrets,
      ...(options.taskEnvironment === undefined ? {} : { taskEnvironment: options.taskEnvironment }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.sampleProcessMetrics === undefined ? {} : { sampleProcessMetrics: options.sampleProcessMetrics }),
    };

    const first = await runSingleRuntimeCycle(canonicalRoot, config, cycleOpts);
    let finalCycle = first;
    let restartVerified: boolean | null = null;

    if (first.outcome === "COMPLETE" && config.restart_check === true) {
      const second = await runSingleRuntimeCycle(canonicalRoot, config, cycleOpts);
      restartVerified = second.outcome === "COMPLETE";
      if (!restartVerified) {
        finalCycle = {
          ...second,
          reason_code: second.outcome === "FINDINGS" ? "RESTART_CHECK_FAILED" : second.reason_code,
          reason_text: `Restart verification failed: ${second.reason_text}`,
        };
      }
    }

    const endSource = readSource(canonicalRoot);
    const drifted =
      endSource.head_sha !== startSource.head_sha || endSource.tree_digest !== startSource.tree_digest;
    const durationMs = Date.now() - runStartedAt;

    let report: RuntimeReportV1 = drifted
      ? {
          schema_version: RUNTIME_REPORT_SCHEMA_VERSION,
          kind: "runtime",
          ascout_version: ASCOUT_PACKAGE_VERSION,
          config_path: normalizedCfgRel,
          command_surface_changed: admission.commandSurfaceChanged,
          execution_admission: admission.executionAdmission as "normal" | "explicit_changed_surface_override",
          outcome: "SOURCE_DRIFT",
          exit_code: 3,
          reason_code: "SOURCE_DRIFT",
          reason_text: "Repository files changed during runtime verification; verdict discarded.",
          source_identity: sourceIdentity,
          cleanup_complete: finalCycle.cleanup_complete,
          startup_ms: finalCycle.startup_ms,
          duration_ms: durationMs,
          restart_verified: restartVerified,
          matched_error_patterns: finalCycle.matched_error_patterns,
          metrics: finalCycle.metrics,
          probes: finalCycle.probes,
          stdout_preview: finalCycle.stdout_preview,
          stderr_preview: finalCycle.stderr_preview,
        }
      : {
          schema_version: RUNTIME_REPORT_SCHEMA_VERSION,
          kind: "runtime",
          ascout_version: ASCOUT_PACKAGE_VERSION,
          config_path: normalizedCfgRel,
          command_surface_changed: admission.commandSurfaceChanged,
          execution_admission: admission.executionAdmission as "normal" | "explicit_changed_surface_override",
          outcome: finalCycle.outcome,
          exit_code: finalCycle.exit_code,
          reason_code: finalCycle.reason_code,
          reason_text: finalCycle.reason_text,
          source_identity: sourceIdentity,
          cleanup_complete: finalCycle.cleanup_complete,
          startup_ms: finalCycle.startup_ms,
          duration_ms: durationMs,
          restart_verified: restartVerified,
          matched_error_patterns: finalCycle.matched_error_patterns,
          metrics: finalCycle.metrics,
          probes: finalCycle.probes,
          stdout_preview: finalCycle.stdout_preview,
          stderr_preview: finalCycle.stderr_preview,
        };

    if (options.record === true && !drifted) {
      const manifest = await recordEvidenceV1(canonicalRoot, {
        kind: "runtime",
        verdict: report.outcome,
        exit_code: report.exit_code,
        summary: report.reason_text,
        payload: report,
        secrets,
        source: startEvidenceSource,
        skipLock: true,
      });
      report = { ...report, evidence_id: manifest.evidence_id };
    }

    return { kind: "report", report };
  } finally {
    await lock.release();
  }
}

export function renderRuntimeReportTerminalV1(report: RuntimeReportV1): string {
  const lines = [
    `ascout runtime: ${report.outcome} (${escapeTerminalText(report.reason_code)})`,
    `  config: ${escapeTerminalText(report.config_path)} (${report.execution_admission})`,
    `  probes: ${report.probes.length}, duration: ${report.duration_ms}ms, cleanup: ${report.cleanup_complete ? "ok" : "incomplete"}`,
    `  detail: ${escapeTerminalText(report.reason_text)}`,
  ];
  if (report.restart_verified !== null) {
    lines.push(`  restart check: ${report.restart_verified ? "PASS" : "FAIL"}`);
  }
  if (report.evidence_id !== undefined) {
    lines.push(`  evidence: ${escapeTerminalText(report.evidence_id)}`);
  }
  return lines.join("\n");
}
