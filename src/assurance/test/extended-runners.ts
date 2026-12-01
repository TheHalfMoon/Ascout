import { createHash } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

import { composeSourceState } from "../../check.js";
import { readBoundedRegularFileV1 } from "../../evidence/cas-store.js";
import { runProcess } from "../../process.js";
import type { ReceiptV1, SourceStateV1 } from "../../receipt/model.js";
import {
  normalizeExternalRunnerContractOutputV1,
  type NormalizedContractObservationV1,
} from "./contract-adapter.js";
import {
  runIsolatedDiffMutationV1,
  type IsolatedMutationRunResultV1,
  type MutationCommandSpecV1,
} from "./mutation-runner.js";
import {
  normalizeExternalPerformanceRecoveryOutputV1,
  type NormalizedPerformanceRecoveryObservationV1,
} from "./performance-recovery-adapter.js";
import type { TestProfile } from "./profile-policy.js";
import {
  normalizeExternalPropertyFuzzOutputV1,
  type NormalizedPropertyFuzzObservationV1,
} from "./property-fuzz-adapter.js";

const WALK_EXCLUDED_DIRS = new Set<string>([
  ".git",
  ".ascout",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".turbo",
  "target",
  "vendor",
]);

const MAX_CONTRACT_FILE_BYTES = 512 * 1024;
const MAX_DISCOVERY_FILES = 1_000;
const MAX_DISCOVERY_DIRS = 500;
const DEFAULT_PROPERTY_SEED = "42";
const SHA1_HEAD_RE = /^[0-9a-f]{40}$/u;

function sanitizeAdapterTextV1(raw: string, maxLen: number): string {
  const cleaned = raw
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/gu, "")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length === 0 ? "check failed" : cleaned.slice(0, maxLen);
}

function isContainedRepoPath(canonicalRoot: string, candidateAbs: string): boolean {
  const rel = relative(canonicalRoot, candidateAbs);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function walkRepoRelativeFiles(
  repoRoot: string,
  limits: { readonly maxFiles?: number | undefined; readonly maxDirs?: number | undefined } = {},
): { readonly files: readonly string[]; readonly truncated: boolean } {
  const maxFiles = limits.maxFiles ?? MAX_DISCOVERY_FILES;
  const maxDirs = limits.maxDirs ?? MAX_DISCOVERY_DIRS;
  const out: string[] = [];
  const stack: Array<{ readonly abs: string; readonly rel: string }> = [{ abs: repoRoot, rel: "" }];
  let visitedDirs = 0;
  let truncated = false;
  while (stack.length > 0) {
    if (out.length >= maxFiles || visitedDirs >= maxDirs) {
      truncated = true;
      break;
    }
    const cur = stack.pop()!;
    visitedDirs += 1;
    const entries = readdirSync(cur.abs).sort();
    const subdirs: Array<{ readonly abs: string; readonly rel: string }> = [];
    for (const name of entries) {
      if (out.length >= maxFiles) {
        truncated = true;
        break;
      }
      const abs = join(cur.abs, name);
      const rel = cur.rel === "" ? name : `${cur.rel}/${name}`;
      const stat = lstatSync(abs, { bigint: true, throwIfNoEntry: false });
      if (stat === undefined || stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (!WALK_EXCLUDED_DIRS.has(name)) subdirs.push({ abs, rel });
        continue;
      }
      out.push(rel);
    }
    for (let i = subdirs.length - 1; i >= 0; i -= 1) stack.push(subdirs[i]!);
  }
  return { files: out.sort(), truncated };
}

export interface PropertyFuzzRunnerSpecV1 {
  readonly file: string;
  readonly argvPrefix: readonly string[];
  readonly kind?: "js" | "python";
  readonly workingDirectoryRel?: string | null;
}

export interface PropertyFuzzDiscoveryResultV1 {
  readonly status: "PASS" | "FAIL" | "INCOMPLETE" | "NOT_APPLICABLE";
  readonly reason_code: string;
  readonly discovered_files: readonly string[];
  readonly seed: string;
  readonly observation: NormalizedPropertyFuzzObservationV1 | null;
}

export interface PropertyFuzzRunnerOptionsV1 {
  readonly headSha: string;
  readonly sourceIdentity: string;
  readonly budgetMs: number;
  readonly seed?: string;
  readonly maxDiscoveryFiles?: number;
  readonly maxDiscoveryDirs?: number;
  readonly testRunner?: PropertyFuzzRunnerSpecV1 | null;
  readonly pythonRunner?: PropertyFuzzRunnerSpecV1 | null;
  readonly taskEnvironment?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly executeSuite?: (
    cwd: string,
    file: string,
    argv: readonly string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
  ) => Promise<{
    readonly exit_code: number | null;
    readonly timed_out: boolean;
    readonly outcome?: string;
    readonly stdout: string;
    readonly stderr: string;
  }>;
}

const JS_PROPERTY_FUZZ_FILE_RE = /\.(?:prop|property|fuzz)\.[cm]?[jt]sx?$/iu;

function isPythonPropertyFuzzFile(relPath: string): boolean {
  const base = basename(relPath).toLowerCase();
  return base.startsWith("test_") && base.endsWith(".py") && (base.includes("prop") || base.includes("fuzz"));
}

function isPropertyFuzzFile(relPath: string): boolean {
  return JS_PROPERTY_FUZZ_FILE_RE.test(relPath) || isPythonPropertyFuzzFile(relPath);
}

function safePositionalFileArg(relPath: string): string {
  return relPath.startsWith("-") ? `./${relPath}` : relPath;
}

function extractConfigFlagArgs(argv: readonly string[]): readonly string[] {
  const out: string[] = [];
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--config" && i + 1 < argv.length) {
      out.push("--config", argv[i + 1]!);
      i += 1;
    } else if (token.startsWith("--config=")) {
      out.push(token);
    }
  }
  return out;
}

function resolveContainedRunnerFile(
  rawFile: string,
  canonicalRepo: string | null,
  scopeRel: string | null,
): string | null {
  const hasSeparator = /[/\\]/u.test(rawFile);
  if (!hasSeparator) return rawFile;
  if (canonicalRepo === null) return rawFile;
  const baseDir = scopeRel === null ? canonicalRepo : resolve(canonicalRepo, scopeRel);
  const abs = resolve(baseDir, rawFile);
  if (isAbsolute(rawFile)) {
    return isContainedRepoPath(canonicalRepo, abs) ? relative(canonicalRepo, abs) : rawFile;
  }
  if (!isContainedRepoPath(canonicalRepo, abs)) {
    return null;
  }
  return relative(canonicalRepo, abs);
}

/**
 * Derives already-admitted mutation and property/fuzz test runner commands directly from a
 * passing `check` receipt so extended profiles never invent unverified repository commands,
 * never escape the repository root via monorepo-relative executable paths, and preserve
 * `-m pytest` / `--config` flags.
 */
export function resolveExtendedRunnersFromReceiptV1(
  receipt: ReceiptV1,
  repoRoot?: string,
): {
  readonly mutationCommand: MutationCommandSpecV1 | null;
  readonly propertyFuzzRunner: PropertyFuzzRunnerSpecV1 | null;
  readonly pythonPropertyFuzzRunner: PropertyFuzzRunnerSpecV1 | null;
} {
  const canonicalRepo = repoRoot === undefined ? null : realpathSync.native(repoRoot);
  const scopeRel =
    receipt.selection?.initial_scope.kind === "package" && typeof receipt.selection.initial_scope.path === "string"
      ? receipt.selection.initial_scope.path
      : null;

  const jsTest = receipt.tasks.find(
    (task) =>
      task.task_type === "test" &&
      task.status === "PASS" &&
      !task.argv_redacted &&
      Array.isArray(task.argv) &&
      task.argv.length > 0,
  );
  const pyTest = receipt.tasks.find(
    (task) =>
      task.task_type === "pytestBasic" &&
      task.status === "PASS" &&
      !task.argv_redacted &&
      Array.isArray(task.argv) &&
      task.argv.length > 0,
  );

  let mutationCommand: MutationCommandSpecV1 | null = null;
  let propertyFuzzRunner: PropertyFuzzRunnerSpecV1 | null = null;
  let pythonPropertyFuzzRunner: PropertyFuzzRunnerSpecV1 | null = null;

  if (jsTest !== undefined) {
    const safeFile = resolveContainedRunnerFile(jsTest.argv[0]!, canonicalRepo, scopeRel);
    if (safeFile !== null) {
      const configArgs = extractConfigFlagArgs(jsTest.argv);
      const cwdOpt = scopeRel === null ? {} : { workingDirectoryRel: scopeRel };
      if (jsTest.tool_name === "vitest") {
        mutationCommand = { file: safeFile, argv: ["run", ...configArgs], ...cwdOpt };
        propertyFuzzRunner = { file: safeFile, argvPrefix: ["run", ...configArgs], kind: "js", ...cwdOpt };
      } else if (jsTest.tool_name === "jest") {
        mutationCommand = { file: safeFile, argv: ["--ci", "--runInBand", ...configArgs], ...cwdOpt };
        propertyFuzzRunner = { file: safeFile, argvPrefix: ["--ci", "--runInBand", ...configArgs], kind: "js", ...cwdOpt };
      } else {
        mutationCommand = { file: safeFile, argv: jsTest.argv.slice(1), ...cwdOpt };
      }
    }
  }

  if (pyTest !== undefined) {
    const safeFile = resolveContainedRunnerFile(pyTest.argv[0]!, canonicalRepo, null);
    if (safeFile !== null) {
      const isModulePytest = pyTest.argv[1] === "-m" && pyTest.argv[2] === "pytest";
      const isDirectPytest = pyTest.tool_name === "pytest" || basename(safeFile).toLowerCase().includes("pytest");
      if (isModulePytest) {
        pythonPropertyFuzzRunner = { file: safeFile, argvPrefix: ["-m", "pytest", "-q"], kind: "python" };
      } else if (isDirectPytest) {
        pythonPropertyFuzzRunner = { file: safeFile, argvPrefix: ["-q"], kind: "python" };
      }
    }
  }

  return {
    mutationCommand,
    propertyFuzzRunner: propertyFuzzRunner ?? pythonPropertyFuzzRunner,
    pythonPropertyFuzzRunner,
  };
}

/**
 * Discovers repository property/fuzz test files (`*.prop.*`, `*.property.*`, `*.fuzz.*`,
 * `test_*prop*.py`, `test_*fuzz*.py`) and executes them with a deterministic seed when matching
 * test runner(s) are configured. Never silently drops Python or JS property tests in polyglot repos.
 */
export async function runPropertyFuzzChecksV1(
  repoRoot: string,
  options: PropertyFuzzRunnerOptionsV1,
): Promise<PropertyFuzzDiscoveryResultV1> {
  const seed = options.seed ?? DEFAULT_PROPERTY_SEED;
  const walked = walkRepoRelativeFiles(repoRoot, {
    maxFiles: options.maxDiscoveryFiles,
    maxDirs: options.maxDiscoveryDirs,
  });
  const discoveredAll = walked.files.filter((rel) => isPropertyFuzzFile(rel));
  if (discoveredAll.length === 0) {
    return {
      status: "NOT_APPLICABLE",
      reason_code: "NO_PROPERTY_FUZZ_TESTS",
      discovered_files: [],
      seed,
      observation: null,
    };
  }

  const jsFiles = discoveredAll.filter((rel) => JS_PROPERTY_FUZZ_FILE_RE.test(rel));
  const pyFiles = discoveredAll.filter((rel) => isPythonPropertyFuzzFile(rel));

  const jsRunner =
    options.testRunner !== null && options.testRunner !== undefined && options.testRunner.kind !== "python"
      ? options.testRunner
      : null;
  const pyRunner =
    options.pythonRunner ??
    (options.testRunner !== null && options.testRunner !== undefined && options.testRunner.kind === "python"
      ? options.testRunner
      : null);

  const missingJsRunner = jsFiles.length > 0 && jsRunner === null;
  const missingPyRunner = pyFiles.length > 0 && pyRunner === null;
  if (missingJsRunner || missingPyRunner) {
    return {
      status: "INCOMPLETE",
      reason_code: "NO_PROPERTY_FUZZ_RUNNER",
      discovered_files: discoveredAll,
      seed,
      observation: null,
    };
  }

  if (options.budgetMs <= 0 || options.signal?.aborted === true) {
    return {
      status: "INCOMPLETE",
      reason_code: "PROPERTY_FUZZ_BUDGET_EXCEEDED",
      discovered_files: discoveredAll,
      seed,
      observation: null,
    };
  }

  const canonicalRepo = realpathSync.native(repoRoot);
  const execute =
    options.executeSuite ??
    (async (cwd: string, file: string, argv: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number) => {
      const res = await runProcess({
        file,
        argv,
        cwd,
        env,
        resolve_bare_file_outside: canonicalRepo,
        require_tree_exit: true,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        timeout_ms: timeoutMs,
        termination_grace_ms: 500,
        capture_cap_bytes: 32 * 1024,
      });
      return {
        exit_code: res.exit_code,
        timed_out: res.timed_out,
        outcome: res.outcome,
        stdout: res.stdout.bytes.toString("utf8"),
        stderr: res.stderr.bytes.toString("utf8"),
      };
    });

  const env: NodeJS.ProcessEnv = {
    ...(options.taskEnvironment ?? process.env),
    ASCOUT_PROPERTY_SEED: seed,
  };

  const runs: Array<{ readonly runner: PropertyFuzzRunnerSpecV1; readonly files: readonly string[] }> = [];
  if (jsFiles.length > 0 && jsRunner !== null) runs.push({ runner: jsRunner, files: jsFiles });
  if (pyFiles.length > 0 && pyRunner !== null) runs.push({ runner: pyRunner, files: pyFiles });

  const deadline = Date.now() + options.budgetMs;
  const counterexamples: string[] = [];
  let hadFailure = false;
  let hadTimeout = false;
  let hadRunnerError = false;

  for (const batch of runs) {
    const remaining = deadline - Date.now();
    if (remaining <= 0 || Boolean(options.signal?.aborted)) {
      hadTimeout = true;
      break;
    }
    let batchCwd = canonicalRepo;
    if (batch.runner.workingDirectoryRel) {
      const candidateCwd = resolve(canonicalRepo, batch.runner.workingDirectoryRel);
      let realCwd: string | null = null;
      try {
        realCwd = realpathSync.native(candidateCwd);
      } catch {
        realCwd = null;
      }
      if (realCwd === null || !isContainedRepoPath(canonicalRepo, realCwd)) {
        hadRunnerError = true;
        continue;
      }
      batchCwd = realCwd;
    }
    let execFile = batch.runner.file;
    if (!isAbsolute(execFile) && /[/\\]/u.test(execFile)) {
      const candidateFile = resolve(canonicalRepo, execFile);
      if (!isContainedRepoPath(canonicalRepo, candidateFile)) {
        hadRunnerError = true;
        continue;
      }
      execFile = candidateFile;
    }
    const positionalFiles = batch.files.map((rel) => {
      const relToCwd =
        batchCwd === canonicalRepo
          ? rel
          : relative(batchCwd, resolve(canonicalRepo, rel)).replace(/\\/gu, "/");
      return safePositionalFileArg(relToCwd);
    });
    const argv = [...batch.runner.argvPrefix, ...positionalFiles];
    const res = await execute(batchCwd, execFile, argv, env, remaining);
    const outcome = res.outcome ?? "exited";
    if (res.timed_out || outcome === "timed_out") {
      hadTimeout = true;
    } else if (outcome !== "exited" || typeof res.exit_code !== "number") {
      hadRunnerError = true;
    } else if (res.exit_code !== 0) {
      hadFailure = true;
      const detail = sanitizeAdapterTextV1(res.stderr || res.stdout, 200);
      counterexamples.push(sanitizeAdapterTextV1(`${batch.files[0]!}: exit ${String(res.exit_code)} (${detail})`, 480));
    }
  }

  const externalStatus: "PASS" | "FAIL" | "ERROR" = hadFailure
    ? "FAIL"
    : hadTimeout || hadRunnerError
      ? "ERROR"
      : "PASS";
  const digest = createHash("sha256")
    .update(JSON.stringify({ discoveredAll, seed, externalStatus, counterexamples }))
    .digest("hex");

  const observation = SHA1_HEAD_RE.test(options.headSha)
    ? normalizeExternalPropertyFuzzOutputV1({
        schema_version: 1,
        adapter_id: "ascout-property-fuzz-v1",
        kind: "property",
        source_identity: options.sourceIdentity,
        head_sha: options.headSha,
        status: externalStatus,
        property_ref: sanitizeAdapterTextV1(`property:${discoveredAll.join(",")}`, 512),
        seed_ref: `seed:${seed}`,
        observed_case_count: discoveredAll.length,
        result_digest: digest,
        counterexamples: [...new Set(counterexamples)],
        effect_requirements: ["E1_LOCAL_DETERMINISTIC_PROCESS"],
        limitations: hadTimeout
          ? ["property-fuzz:timed-out"]
          : hadRunnerError
            ? ["property-fuzz:runner-error"]
            : [],
      })
    : null;

  return {
    status: externalStatus === "PASS" ? "PASS" : externalStatus === "FAIL" ? "FAIL" : "INCOMPLETE",
    reason_code:
      externalStatus === "PASS"
        ? "PROPERTY_FUZZ_PASSED"
        : externalStatus === "FAIL"
          ? "PROPERTY_FUZZ_FAILED"
          : hadTimeout
            ? "PROPERTY_FUZZ_TIMED_OUT"
            : "PROPERTY_FUZZ_RUNNER_ERROR",
    discovered_files: discoveredAll,
    seed,
    observation,
  };
}

export interface ContractSchemaCheckResultV1 {
  readonly status: "PASS" | "FAIL" | "INCOMPLETE" | "NOT_APPLICABLE";
  readonly reason_code: string;
  readonly checked_files: readonly string[];
  readonly failures: readonly string[];
  readonly truncated: boolean;
  readonly observation: NormalizedContractObservationV1 | null;
}

const CONTRACT_SCHEMA_FILE_RE =
  /(?:^|\/)(?:package\.json|ascout\.config\.json|openapi\.json|[^/]+\.(?:schema|contract)\.json)$/iu;

function validateContractJson(relPath: string, rawText: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return `${relPath}: invalid JSON`;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return `${relPath}: root value must be a JSON object`;
  }
  const obj = parsed as Record<string, unknown>;
  const base = basename(relPath).toLowerCase();
  if (base === "package.json") {
    if (typeof obj.name !== "string" || obj.name.trim() === "") {
      return `${relPath}: missing non-empty string "name"`;
    }
    if (obj.version !== undefined && typeof obj.version !== "string") {
      return `${relPath}: "version" must be a string when present`;
    }
  } else if (base === "openapi.json") {
    if (typeof obj.openapi !== "string" || typeof obj.paths !== "object" || obj.paths === null || Array.isArray(obj.paths)) {
      return `${relPath}: OpenAPI contract requires string "openapi" and object "paths"`;
    }
  } else if (base.endsWith(".schema.json")) {
    if (obj.$schema === undefined && obj.type === undefined && obj.properties === undefined && obj.anyOf === undefined && obj.oneOf === undefined) {
      return `${relPath}: JSON Schema file missing schema keywords ($schema/type/properties/anyOf/oneOf)`;
    }
  }
  return null;
}

/**
 * Validates discovered JSON contract and schema manifests (`package.json`, `ascout.config.json`,
 * `openapi.json`, `*.schema.json`, `*.contract.json`) via non-following bounded reads and
 * normalizes the result via `normalizeExternalRunnerContractOutputV1`.
 */
export function runContractSchemaChecksV1(
  repoRoot: string,
  options: {
    readonly headSha: string;
    readonly sourceIdentity: string;
    readonly maxDiscoveryFiles?: number;
    readonly maxDiscoveryDirs?: number;
  },
): ContractSchemaCheckResultV1 {
  const walked = walkRepoRelativeFiles(repoRoot, {
    maxFiles: options.maxDiscoveryFiles,
    maxDirs: options.maxDiscoveryDirs,
  });
  const candidates = walked.files.filter((rel) => CONTRACT_SCHEMA_FILE_RE.test(rel));
  if (candidates.length === 0) {
    return {
      status: walked.truncated ? "INCOMPLETE" : "NOT_APPLICABLE",
      reason_code: walked.truncated ? "CONTRACT_DISCOVERY_TRUNCATED" : "NO_CONTRACT_FILES",
      checked_files: [],
      failures: [],
      truncated: walked.truncated,
      observation: null,
    };
  }
  const failures: string[] = [];
  for (const rel of candidates) {
    const read = readBoundedRegularFileV1(join(repoRoot, rel), MAX_CONTRACT_FILE_BYTES);
    if (read.kind !== "ok") {
      failures.push(`${rel}: unreadable or oversized contract file`);
      continue;
    }
    const err = validateContractJson(rel, read.bytes.toString("utf8"));
    if (err !== null) failures.push(err);
  }
  const digest = createHash("sha256")
    .update(JSON.stringify({ candidates, failures, truncated: walked.truncated }))
    .digest("hex");
  const status: "PASS" | "FAIL" | "INCOMPLETE" =
    failures.length > 0 ? "FAIL" : walked.truncated ? "INCOMPLETE" : "PASS";
  const uniqueLimitations = [
    ...new Set([
      ...failures.map((f) => sanitizeAdapterTextV1(f, 200)),
      ...(walked.truncated ? ["contract-discovery:truncated"] : []),
    ]),
  ];
  const observation = SHA1_HEAD_RE.test(options.headSha)
    ? normalizeExternalRunnerContractOutputV1({
        schema_version: 1,
        adapter_id: "ascout-contract-schema-v1",
        kind: "schema",
        source_identity: options.sourceIdentity,
        head_sha: options.headSha,
        status: status === "FAIL" ? "FAIL" : status === "INCOMPLETE" ? "ERROR" : "PASS",
        contract_ref: `contracts:${candidates.length}`,
        schema_ref: sanitizeAdapterTextV1(candidates[0]!, 512),
        observed_case_count: candidates.length,
        result_digest: digest,
        limitations: uniqueLimitations,
      })
    : null;
  return {
    status,
    reason_code:
      status === "FAIL"
        ? "CONTRACT_VALIDATION_FAILED"
        : status === "INCOMPLETE"
          ? "CONTRACT_DISCOVERY_TRUNCATED"
          : "CONTRACTS_VALID",
    checked_files: candidates,
    failures,
    truncated: walked.truncated,
    observation,
  };
}

export interface PerformanceRecoveryCheckResultV1 {
  readonly status: "PASS" | "FAIL";
  readonly reason_code: string;
  readonly budget_ms: number;
  readonly elapsed_ms: number;
  readonly lock_released: boolean;
  readonly performance: NormalizedPerformanceRecoveryObservationV1 | null;
  readonly recovery: NormalizedPerformanceRecoveryObservationV1 | null;
}

/**
 * Evaluates wall-time budget compliance and post-run recovery invariants (`.ascout/run.lock`
 * cleanly released, zero `ERROR`/`FLAKY` tasks) and normalizes both observations through
 * `normalizeExternalPerformanceRecoveryOutputV1`.
 */
export function runPerformanceRecoveryChecksV1(
  repoRoot: string,
  receipt: ReceiptV1,
  options: { readonly budgetMs: number; readonly elapsedMs: number; readonly sourceIdentity: string },
): PerformanceRecoveryCheckResultV1 {
  const safeBudget = Math.max(0, Math.trunc(options.budgetMs));
  const safeElapsed = Math.max(0, Math.trunc(options.elapsedMs));
  const withinBudget = safeElapsed <= safeBudget;
  const lockStat = lstatSync(join(repoRoot, ".ascout", "run.lock"), { bigint: true, throwIfNoEntry: false });
  const lockReleased = lockStat === undefined;
  const flakyOrError = receipt.tasks.some((t) => t.status === "FLAKY" || t.status === "ERROR");
  const recoveryOk = lockReleased && !flakyOrError;
  const headSha = receipt.source.start.head_sha;

  const perfDigest = createHash("sha256")
    .update(JSON.stringify({ run_id: receipt.run.run_id, safeBudget, safeElapsed, withinBudget }))
    .digest("hex");
  const recDigest = createHash("sha256")
    .update(JSON.stringify({ run_id: receipt.run.run_id, lockReleased, flakyOrError }))
    .digest("hex");

  const canNormalize = SHA1_HEAD_RE.test(headSha);
  const performance = canNormalize
    ? normalizeExternalPerformanceRecoveryOutputV1({
        schema_version: 1,
        adapter_id: "ascout-performance-v1",
        kind: "performance",
        source_identity: options.sourceIdentity,
        head_sha: headSha,
        status: withinBudget ? "PASS" : "FAIL",
        suite_ref: `check:${receipt.run.run_id}`,
        metric_ref: "wall_time_ms",
        recovery_ref: null,
        observed_case_count: Math.max(1, receipt.tasks.length),
        budget_ms: safeBudget,
        elapsed_ms: safeElapsed,
        omitted_classes: [],
        result_digest: perfDigest,
        limitations: withinBudget ? [] : ["wall-time budget exceeded"],
      })
    : null;

  const recovery = canNormalize
    ? normalizeExternalPerformanceRecoveryOutputV1({
        schema_version: 1,
        adapter_id: "ascout-recovery-v1",
        kind: "recovery",
        source_identity: options.sourceIdentity,
        head_sha: headSha,
        status: recoveryOk ? "PASS" : "FAIL",
        suite_ref: `check:${receipt.run.run_id}`,
        metric_ref: null,
        recovery_ref: "run-lock-and-task-stability",
        observed_case_count: Math.max(1, receipt.tasks.length),
        budget_ms: safeBudget,
        elapsed_ms: safeElapsed,
        omitted_classes: [],
        result_digest: recDigest,
        limitations: [
          ...(!lockReleased ? ["stale .ascout/run.lock remained after check"] : []),
          ...(flakyOrError ? ["flaky or errored tasks observed in check receipt"] : []),
        ],
      })
    : null;

  const passed = withinBudget && recoveryOk;
  return {
    status: passed ? "PASS" : "FAIL",
    reason_code: !withinBudget
      ? "WALL_TIME_BUDGET_EXCEEDED"
      : !recoveryOk
        ? "RECOVERY_INVARIANT_FAILED"
        : "PERFORMANCE_AND_RECOVERY_PASSED",
    budget_ms: safeBudget,
    elapsed_ms: safeElapsed,
    lock_released: lockReleased,
    performance,
    recovery,
  };
}

export interface ExtendedProfileExecutionOptionsV1 {
  readonly budgetMs: number;
  readonly startedAtMs: number;
  readonly useSandbox: boolean;
  readonly taskEnvironment?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly readSourceState?: (repoRoot: string) => Pick<SourceStateV1, "head_sha" | "tree_digest">;
}

export interface ExtendedProfileExecutionSummaryV1 {
  readonly source_drifted?: boolean;
  readonly mutation?: IsolatedMutationRunResultV1;
  readonly property_fuzz?: PropertyFuzzDiscoveryResultV1;
  readonly contract?: ContractSchemaCheckResultV1;
  readonly performance_recovery?: PerformanceRecoveryCheckResultV1;
}

function sourceStateDrifted(
  expected: Pick<SourceStateV1, "head_sha" | "tree_digest">,
  observed: Pick<SourceStateV1, "head_sha" | "tree_digest">,
): boolean {
  return observed.head_sha !== expected.head_sha || observed.tree_digest !== expected.tree_digest;
}

function readStrictConfigBudgetMs(repoRoot: string, profileBudgetMs: number): number {
  const read = readBoundedRegularFileV1(join(repoRoot, "ascout.config.json"), MAX_CONTRACT_FILE_BYTES);
  if (read.kind !== "ok") return profileBudgetMs;
  try {
    const parsed = JSON.parse(read.bytes.toString("utf8")) as { budgetMs?: unknown };
    if (typeof parsed.budgetMs === "number" && Number.isSafeInteger(parsed.budgetMs) && parsed.budgetMs >= 1) {
      return Math.min(profileBudgetMs, parsed.budgetMs);
    }
  } catch {
    // Ignore malformed config here; check already validated config before extended engines ran.
  }
  return profileBudgetMs;
}

/**
 * Runs the profile-specific extended engines for `DEEP` and `RELEASE` within the remaining
 * profile wall-time budget while verifying source stability before and after execution.
 * Never runs unsandboxed repository commands when `--sandbox` is active.
 */
export async function runExtendedTestProfileEnginesV1(
  repoRoot: string,
  profile: TestProfile,
  receipt: ReceiptV1,
  options: ExtendedProfileExecutionOptionsV1,
): Promise<ExtendedProfileExecutionSummaryV1 | undefined> {
  if (
    (profile !== "DEEP" && profile !== "RELEASE") ||
    receipt.summary.exit_code === 2 ||
    receipt.summary.exit_code === 3
  ) {
    return undefined;
  }

  const readSource = options.readSourceState ?? composeSourceState;
  const startSource = receipt.source.start;
  if (sourceStateDrifted(startSource, readSource(repoRoot))) {
    return { source_drifted: true };
  }

  const effectiveBudgetMs = readStrictConfigBudgetMs(repoRoot, options.budgetMs);
  const headSha = startSource.head_sha;
  const sourceIdentity = `${headSha}:${startSource.tree_digest}`;
  let mutation: IsolatedMutationRunResultV1;
  let propertyFuzz: PropertyFuzzDiscoveryResultV1;

  if (options.useSandbox) {
    mutation = {
      status: "INCOMPLETE",
      reason_code: "SANDBOX_EXTENDED_NOT_SUPPORTED",
      attempted_count: 0,
      killed_count: 0,
      survived_count: 0,
      timed_out_count: 0,
      error_count: 0,
      skipped_budget_count: 0,
      observation: null,
    };
    propertyFuzz = {
      status: "INCOMPLETE",
      reason_code: "SANDBOX_EXTENDED_NOT_SUPPORTED",
      discovered_files: [],
      seed: DEFAULT_PROPERTY_SEED,
      observation: null,
    };
  } else {
    const runners = resolveExtendedRunnersFromReceiptV1(receipt, repoRoot);
    const remainingForMutation = effectiveBudgetMs - (Date.now() - options.startedAtMs);
    mutation = await runIsolatedDiffMutationV1(repoRoot, {
      headSha,
      sourceIdentity,
      attemptId: receipt.run.run_id,
      testCommand: runners.mutationCommand,
      budgetMs: remainingForMutation,
      ...(options.taskEnvironment === undefined ? {} : { taskEnvironment: options.taskEnvironment }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const remainingForProperty = effectiveBudgetMs - (Date.now() - options.startedAtMs);
    propertyFuzz = await runPropertyFuzzChecksV1(repoRoot, {
      headSha,
      sourceIdentity,
      budgetMs: remainingForProperty,
      testRunner: runners.propertyFuzzRunner,
      pythonRunner: runners.pythonPropertyFuzzRunner,
      ...(options.taskEnvironment === undefined ? {} : { taskEnvironment: options.taskEnvironment }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  }

  let contract: ContractSchemaCheckResultV1 | undefined;
  let performanceRecovery: PerformanceRecoveryCheckResultV1 | undefined;
  if (profile === "RELEASE") {
    contract = runContractSchemaChecksV1(repoRoot, { headSha, sourceIdentity });
    performanceRecovery = runPerformanceRecoveryChecksV1(repoRoot, receipt, {
      budgetMs: effectiveBudgetMs,
      elapsedMs: Date.now() - options.startedAtMs,
      sourceIdentity,
    });
  }

  if (sourceStateDrifted(startSource, readSource(repoRoot))) {
    return { source_drifted: true };
  }

  return {
    mutation,
    property_fuzz: propertyFuzz,
    ...(contract === undefined ? {} : { contract }),
    ...(performanceRecovery === undefined ? {} : { performance_recovery: performanceRecovery }),
  };
}
