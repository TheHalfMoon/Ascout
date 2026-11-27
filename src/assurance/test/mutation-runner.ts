import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { readBoundedRegularFileV1, writeAtomicSafeRegularFileV1 } from "../../evidence/cas-store.js";
import { readWorkingTreeComparison } from "../../git.js";
import { runProcess } from "../../process.js";
import { translateStrykerOutputV1, type StrykerMutantStatusV1, type StrykerOutputObservationV1 } from "./stryker-output.js";

export const DEFAULT_MAX_DIFF_MUTANTS = 20 as const;
export const DEFAULT_MUTANT_TIMEOUT_MS = 15_000 as const;
const MAX_MUTATION_SOURCE_BYTES = 256 * 1024;
const MAX_STAGED_FILES = 2_000;
const MAX_STAGED_BYTES = 50 * 1024 * 1024;
const MAX_STAGED_DIRS = 500;
const SHA1_HEAD_RE = /^[0-9a-f]{40}$/u;

const MUTATION_EXCLUDED_DIRS = new Set<string>([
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
]);

const MUTABLE_EXTENSIONS = new Set<string>([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]);

export interface MutationOperatorV1 {
  readonly id: string;
  readonly pattern: RegExp;
  readonly replacement: string;
}

export const DIFF_MUTATION_OPERATORS_V1: readonly MutationOperatorV1[] = [
  { id: "strict-eq-to-neq", pattern: /===/u, replacement: "!==" },
  { id: "strict-neq-to-eq", pattern: /!==/u, replacement: "===" },
  { id: "gte-to-gt", pattern: />=/u, replacement: ">" },
  { id: "lte-to-lt", pattern: /<=/u, replacement: "<" },
  { id: "bool-true-to-false", pattern: /\btrue\b/u, replacement: "false" },
  { id: "bool-false-to-true", pattern: /\bfalse\b/u, replacement: "true" },
  { id: "and-to-or", pattern: /&&/u, replacement: "||" },
  { id: "or-to-and", pattern: /\|\|/u, replacement: "&&" },
  { id: "add-to-sub", pattern: / \+ /u, replacement: " - " },
  { id: "sub-to-add", pattern: / - /u, replacement: " + " },
];

export interface DiffMutantCandidateV1 {
  readonly id: string;
  readonly path: string;
  readonly line: number;
  readonly operator: string;
  readonly original_line: string;
  readonly mutated_line: string;
}

export interface MutationCommandSpecV1 {
  readonly file: string;
  readonly argv: readonly string[];
  readonly workingDirectoryRel?: string | null;
}

export interface IsolatedMutationRunResultV1 {
  readonly status: "PASS" | "FAIL" | "INCOMPLETE" | "NOT_APPLICABLE";
  readonly reason_code: string;
  readonly attempted_count: number;
  readonly killed_count: number;
  readonly survived_count: number;
  readonly timed_out_count: number;
  readonly error_count: number;
  readonly skipped_budget_count: number;
  readonly observation: StrykerOutputObservationV1 | null;
}

export interface IsolatedMutationRunOptionsV1 {
  readonly headSha: string;
  readonly sourceIdentity: string;
  readonly attemptId: string;
  readonly testCommand: MutationCommandSpecV1 | null;
  readonly budgetMs: number;
  readonly maxMutants?: number;
  readonly perMutantTimeoutMs?: number;
  readonly taskEnvironment?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly stageLimits?: { readonly maxFiles?: number; readonly maxBytes?: number; readonly maxDirs?: number };
  readonly changedRangesByFile?: ReadonlyMap<string, readonly (readonly [number, number])[]>;
  readonly executeTest?: (
    cwd: string,
    command: MutationCommandSpecV1,
    timeoutMs: number,
  ) => Promise<{ readonly exit_code: number | null; readonly timed_out: boolean; readonly outcome: string }>;
}

function isTestOrExcludedPath(relPath: string): boolean {
  const normalized = relPath.replaceAll("\\", "/");
  if (normalized.split("/").some((segment) => MUTATION_EXCLUDED_DIRS.has(segment))) return true;
  return /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?|benchmarks?)\//iu.test(normalized) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(normalized);
}

function isCommentOrImportLine(line: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed.length === 0 ||
    trimmed.startsWith("//") ||
    trimmed.startsWith("/*") ||
    trimmed.startsWith("*") ||
    trimmed.startsWith("import ") ||
    trimmed.startsWith("export type ") ||
    trimmed.startsWith("interface ") ||
    trimmed.startsWith("type ")
  );
}

function isSafeRepoRelativePath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.startsWith("/") || relPath.includes("\\") || isAbsolute(relPath)) {
    return false;
  }
  return !relPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

/** Checks whether a repository-relative path (already validated by `isSafeRepoRelativePath`) satisfies Stryker report path rules. */
export function isStrykerSafePathV1(relPath: string): boolean {
  if (relPath.length > 300 || /[\u0000-\u0020\u007f:%?#<>"|*]/u.test(relPath)) {
    return false;
  }
  return !relPath
    .split("/")
    .some(
      (segment) =>
        segment.endsWith(".") ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(segment),
    );
}

/**
 * Deterministically generates up to `maxMutants` single-line mutants restricted strictly to
 * changed source line ranges in non-test JS/TS files.
 */
export function generateDiffMutantsV1(
  files: readonly { readonly path: string; readonly content: string; readonly changedLines: ReadonlySet<number> }[],
  maxMutants: number = DEFAULT_MAX_DIFF_MUTANTS,
): readonly DiffMutantCandidateV1[] {
  const cap = Math.max(0, Math.min(maxMutants, DEFAULT_MAX_DIFF_MUTANTS));
  const sortedFiles = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const out: DiffMutantCandidateV1[] = [];
  let seq = 0;

  for (const file of sortedFiles) {
    if (out.length >= cap) break;
    if (isTestOrExcludedPath(file.path) || !MUTABLE_EXTENSIONS.has(extname(file.path).toLowerCase())) continue;
    const lines = file.content.split("\n");
    const sortedLineNos = [...file.changedLines].sort((a, b) => a - b);
    for (const lineNo of sortedLineNos) {
      if (out.length >= cap) break;
      if (lineNo < 1 || lineNo > lines.length) continue;
      const original = lines[lineNo - 1]!;
      if (isCommentOrImportLine(original)) continue;
      for (const op of DIFF_MUTATION_OPERATORS_V1) {
        const match = op.pattern.exec(original);
        if (match === null) continue;
        const mutated =
          original.slice(0, match.index) +
          op.replacement +
          original.slice(match.index + match[0].length);
        seq += 1;
        out.push({
          id: `m${seq}`,
          path: file.path,
          line: lineNo,
          operator: op.id,
          original_line: original,
          mutated_line: mutated,
        });
        break;
      }
    }
  }
  return out;
}

function isContainedPath(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function readContainedSafeTextFile(canonicalRoot: string, relPath: string, maxBytes: number): string | null {
  if (!isSafeRepoRelativePath(relPath)) return null;
  const absPath = resolve(canonicalRoot, relPath);
  let realAbs: string;
  try {
    realAbs = realpathSync.native(absPath);
  } catch {
    return null;
  }
  if (!isContainedPath(canonicalRoot, realAbs)) return null;
  const read = readBoundedRegularFileV1(absPath, maxBytes);
  if (read.kind !== "ok" || read.bytes.includes(0)) return null;
  return read.bytes.toString("utf8");
}

/** Symlink type for linking `node_modules` into the isolated staging copy. */
export function nodeModulesLinkTypeV1(platform: NodeJS.Platform): "junction" | "dir" {
  return platform === "win32" ? "junction" : "dir";
}

function removeStagingDirSafely(staging: string, linkedDirs: readonly string[]): void {
  for (const linkPath of linkedDirs) {
    try {
      unlinkSync(linkPath);
    } catch {
      // Link already removed by the staging test command.
    }
  }
  rmSync(staging, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

interface StageWorkspaceOptions {
  readonly maxFiles?: number;
  readonly maxBytes?: number;
  readonly maxDirs?: number;
  readonly linkDir?: (target: string, path: string, type: "junction" | "dir") => void;
}

function stageWorkspaceWithLinks(
  repoRoot: string,
  limits: StageWorkspaceOptions = {},
): { readonly staging: string; readonly linkedDirs: readonly string[] } {
  const canonicalRepo = realpathSync.native(repoRoot);
  const maxFiles = limits.maxFiles ?? MAX_STAGED_FILES;
  const maxBytes = limits.maxBytes ?? MAX_STAGED_BYTES;
  const maxDirs = limits.maxDirs ?? MAX_STAGED_DIRS;
  const linkFn = limits.linkDir ?? symlinkSync;
  const staging = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-mut-")));
  const stack: Array<{ readonly src: string; readonly dst: string }> = [{ src: canonicalRepo, dst: staging }];
  const linkedDirs: string[] = [];
  let copiedFiles = 0;
  let copiedBytes = 0;
  let visitedDirs = 0;
  try {
    while (stack.length > 0 && copiedFiles < maxFiles && copiedBytes < maxBytes && visitedDirs < maxDirs) {
      const current = stack.pop()!;
      visitedDirs += 1;
      const entries = readdirSync(current.src).sort();
      for (const name of entries) {
        if (copiedFiles >= maxFiles || copiedBytes >= maxBytes) break;
        const srcPath = join(current.src, name);
        const dstPath = join(current.dst, name);
        const stat = lstatSync(srcPath, { bigint: true, throwIfNoEntry: false });
        if (stat === undefined || stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) {
          if (name === "node_modules") {
            linkFn(
              realpathSync.native(srcPath),
              dstPath,
              nodeModulesLinkTypeV1(process.platform),
            );
            linkedDirs.push(dstPath);
            continue;
          }
          if (MUTATION_EXCLUDED_DIRS.has(name)) continue;
          if (visitedDirs + stack.length >= maxDirs) continue;
          mkdirSync(dstPath, { recursive: true });
          stack.push({ src: srcPath, dst: dstPath });
          continue;
        }
        const read = readBoundedRegularFileV1(srcPath, 2 * 1024 * 1024);
        if (read.kind !== "ok") continue;
        writeFileSync(dstPath, read.bytes);
        copiedFiles += 1;
        copiedBytes += read.bytes.byteLength;
      }
    }
    return { staging, linkedDirs };
  } catch (error) {
    removeStagingDirSafely(staging, linkedDirs);
    throw error;
  }
}

/**
 * Copies repository source and test files (never following symlinks, excluding `.git`, `.ascout`,
 * and build directories) into a fresh `os.tmpdir()` staging directory so mutation execution never
 * modifies the caller's working tree. Links real root and nested `node_modules` directories when
 * present so single-package and monorepo test runners resolve dependencies without duplicating them.
 */
export function stageIsolatedWorkspaceCopyV1(
  repoRoot: string,
  limits: StageWorkspaceOptions = {},
): string {
  return stageWorkspaceWithLinks(repoRoot, limits).staging;
}

function collectDiffRanges(
  repoRoot: string,
  headSha: string,
): ReadonlyMap<string, readonly (readonly [number, number])[]> {
  const comparison = readWorkingTreeComparison(repoRoot, headSha);
  const map = new Map<string, readonly (readonly [number, number])[]>();
  for (const item of comparison.changed_files) {
    if (item.change_kind === "deleted" || item.line_semantics !== "text") continue;
    if (item.changed_new_line_ranges.length > 0) {
      map.set(item.path, item.changed_new_line_ranges);
    }
  }
  return map;
}

function defaultExecuteTest(
  stagingCwd: string,
  canonicalRepo: string,
  command: MutationCommandSpecV1,
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ readonly exit_code: number | null; readonly timed_out: boolean; readonly outcome: string }> {
  const effectiveCwd =
    command.workingDirectoryRel !== undefined &&
    command.workingDirectoryRel !== null &&
    isSafeRepoRelativePath(command.workingDirectoryRel)
      ? resolve(stagingCwd, command.workingDirectoryRel)
      : stagingCwd;
  let execFile = command.file;
  if (!isAbsolute(execFile) && /[/\\]/u.test(execFile)) {
    const candidateFile = resolve(stagingCwd, execFile);
    if (!isContainedPath(stagingCwd, candidateFile)) {
      return Promise.resolve({ exit_code: null, timed_out: false, outcome: "error" });
    }
    execFile = candidateFile;
  }
  return runProcess({
    file: execFile,
    argv: command.argv,
    cwd: effectiveCwd,
    resolve_bare_file_outside: canonicalRepo,
    require_tree_exit: true,
    ...(env === undefined ? {} : { env }),
    ...(signal === undefined ? {} : { signal }),
    timeout_ms: timeoutMs,
    termination_grace_ms: 500,
    capture_cap_bytes: 32 * 1024,
  }).then((res) => ({
    exit_code: res.exit_code,
    timed_out: res.timed_out,
    outcome: res.outcome,
  }));
}

/**
 * Executes diff-scoped mutation testing strictly inside a disposable `os.tmpdir()` copy of
 * `repoRoot` (never mutating `repoRoot` in-place), verifies an unmutated baseline pass first,
 * enforces `maxMutants` (<= 20) and `budgetMs`, and normalizes Stryker-compatible output via
 * `translateStrykerOutputV1`.
 */
export async function runIsolatedDiffMutationV1(
  repoRoot: string,
  options: IsolatedMutationRunOptionsV1,
): Promise<IsolatedMutationRunResultV1> {
  if (options.testCommand === null) {
    return {
      status: "NOT_APPLICABLE",
      reason_code: "NO_TEST_COMMAND",
      attempted_count: 0,
      killed_count: 0,
      survived_count: 0,
      timed_out_count: 0,
      error_count: 0,
      skipped_budget_count: 0,
      observation: null,
    };
  }

  const canonicalRepo = realpathSync.native(repoRoot);
  const changedRanges = options.changedRangesByFile ?? collectDiffRanges(canonicalRepo, options.headSha);
  const candidateInputs: Array<{ readonly path: string; readonly content: string; readonly changedLines: ReadonlySet<number> }> = [];
  for (const [relPath, ranges] of changedRanges.entries()) {
    const content = readContainedSafeTextFile(canonicalRepo, relPath, MAX_MUTATION_SOURCE_BYTES);
    if (content === null) continue;
    const totalLines = content.split("\n").length;
    const lineSet = new Set<number>();
    for (const [start, end] of ranges) {
      const clampedStart = Math.max(1, start);
      const clampedEnd = Math.min(totalLines, end);
      for (let l = clampedStart; l <= clampedEnd; l += 1) lineSet.add(l);
    }
    candidateInputs.push({ path: relPath, content, changedLines: lineSet });
  }

  const candidates = generateDiffMutantsV1(candidateInputs, options.maxMutants ?? DEFAULT_MAX_DIFF_MUTANTS);
  if (candidates.length === 0) {
    return {
      status: "NOT_APPLICABLE",
      reason_code: "NO_DIFF_MUTANTS",
      attempted_count: 0,
      killed_count: 0,
      survived_count: 0,
      timed_out_count: 0,
      error_count: 0,
      skipped_budget_count: 0,
      observation: null,
    };
  }

  if (options.budgetMs <= 0 || options.signal?.aborted === true) {
    return {
      status: "INCOMPLETE",
      reason_code: "MUTATION_BUDGET_EXCEEDED",
      attempted_count: 0,
      killed_count: 0,
      survived_count: 0,
      timed_out_count: 0,
      error_count: 0,
      skipped_budget_count: candidates.length,
      observation: null,
    };
  }

  const execute =
    options.executeTest ??
    ((cwd: string, cmd: MutationCommandSpecV1, timeoutMs: number) =>
      defaultExecuteTest(cwd, canonicalRepo, cmd, timeoutMs, options.taskEnvironment, options.signal));
  const perMutantCap = options.perMutantTimeoutMs ?? DEFAULT_MUTANT_TIMEOUT_MS;
  const deadline = Date.now() + options.budgetMs;

  const staged = stageWorkspaceWithLinks(canonicalRepo, options.stageLimits);
  const staging = staged.staging;
  const fileResults = new Map<string, Array<{ readonly id: string; readonly status: StrykerMutantStatusV1; readonly statusReason?: string }>>();
  let killed = 0;
  let survived = 0;
  let timedOut = 0;
  let errored = 0;
  let skippedBudget = 0;

  try {
    // Baseline verification: confirm the test command passes cleanly on the UNMUTATED staging copy
    // before mutating anything. Otherwise broken staging or runner errors would falsely report Killed.
    const baselineBudget = Math.min(perMutantCap, Math.max(1, deadline - Date.now()));
    const baseline = await execute(staging, options.testCommand, baselineBudget);
    if (baseline.timed_out || baseline.outcome !== "exited" || baseline.exit_code !== 0) {
      return {
        status: "INCOMPLETE",
        reason_code: "MUTATION_BASELINE_FAILED",
        attempted_count: 0,
        killed_count: 0,
        survived_count: 0,
        timed_out_count: baseline.timed_out ? 1 : 0,
        error_count: baseline.timed_out ? 0 : 1,
        skipped_budget_count: candidates.length,
        observation: null,
      };
    }

    for (const mutant of candidates) {
      const remaining = deadline - Date.now();
      if (remaining <= 0 || Boolean(options.signal?.aborted)) {
        skippedBudget += 1;
        const list = fileResults.get(mutant.path) ?? [];
        list.push({ id: mutant.id, status: "Pending", statusReason: "wall-time budget exhausted" });
        fileResults.set(mutant.path, list);
        continue;
      }
      const originalText = readContainedSafeTextFile(staging, mutant.path, MAX_MUTATION_SOURCE_BYTES);
      const targetFile = resolve(staging, mutant.path);
      if (originalText === null) {
        errored += 1;
        const list = fileResults.get(mutant.path) ?? [];
        list.push({ id: mutant.id, status: "RuntimeError", statusReason: "staged target unreadable" });
        fileResults.set(mutant.path, list);
        continue;
      }
      const lines = originalText.split("\n");
      if (lines[mutant.line - 1] !== mutant.original_line) {
        errored += 1;
        const list = fileResults.get(mutant.path) ?? [];
        list.push({ id: mutant.id, status: "RuntimeError", statusReason: "staged target line changed" });
        fileResults.set(mutant.path, list);
        continue;
      }
      lines[mutant.line - 1] = mutant.mutated_line;
      writeAtomicSafeRegularFileV1(targetFile, lines.join("\n"));
      let status: StrykerMutantStatusV1;
      let statusReason: string | undefined;
      try {
        const res = await execute(staging, options.testCommand, Math.min(perMutantCap, remaining));
        if (res.timed_out || res.outcome === "timed_out") {
          status = "Timeout";
          timedOut += 1;
        } else if (res.outcome !== "exited" || typeof res.exit_code !== "number") {
          status = "RuntimeError";
          statusReason = `runner outcome: ${res.outcome}`;
          errored += 1;
        } else if (res.exit_code === 0) {
          status = "Survived";
          survived += 1;
        } else {
          status = "Killed";
          killed += 1;
        }
      } finally {
        writeAtomicSafeRegularFileV1(targetFile, originalText);
      }
      const list = fileResults.get(mutant.path) ?? [];
      list.push(statusReason === undefined ? { id: mutant.id, status } : { id: mutant.id, status, statusReason });
      fileResults.set(mutant.path, list);
    }
  } finally {
    removeStagingDirSafely(staging, staged.linkedDirs);
  }

  let observation: StrykerOutputObservationV1 | null = null;
  const allPathsStrykerSafe = [...fileResults.keys()].every((p) => isStrykerSafePathV1(p));
  if (SHA1_HEAD_RE.test(options.headSha) && allPathsStrykerSafe) {
    const filesObj: Record<string, { readonly mutants: readonly { readonly id: string; readonly status: StrykerMutantStatusV1; readonly statusReason?: string }[] }> = {};
    for (const path of [...fileResults.keys()].sort()) {
      filesObj[path] = { mutants: fileResults.get(path)! };
    }
    const strykerJson = JSON.stringify({
      schemaVersion: "1.0",
      framework: { name: "StrykerJS", version: "10.0.0" },
      files: filesObj,
    });
    const bytes = Buffer.from(strykerJson, "utf8");
    const digest = createHash("sha256").update(bytes).digest("hex");
    observation = translateStrykerOutputV1({
      bytes,
      expected: {
        source_identity: options.sourceIdentity,
        head_sha: options.headSha,
        attempt_id: options.attemptId,
        report_sha256: digest,
      },
      observed: {
        source_identity: options.sourceIdentity,
        head_sha: options.headSha,
        attempt_id: options.attemptId,
      },
      complete: skippedBudget === 0,
      process_exit_code: errored > 0 ? 1 : 0,
    });
  }

  const attempted = killed + survived + timedOut;
  let status: IsolatedMutationRunResultV1["status"];
  let reasonCode: string;
  if (survived > 0) {
    status = "FAIL";
    reasonCode = "MUTANTS_SURVIVED";
  } else if (errored > 0 || skippedBudget > 0 || timedOut > 0) {
    status = "INCOMPLETE";
    reasonCode = errored > 0 ? "MUTATION_RUNNER_ERROR" : skippedBudget > 0 ? "MUTATION_BUDGET_EXCEEDED" : "MUTATION_TIMEOUT";
  } else {
    status = "PASS";
    reasonCode = "ALL_DIFF_MUTANTS_KILLED";
  }

  return {
    status,
    reason_code: reasonCode,
    attempted_count: attempted,
    killed_count: killed,
    survived_count: survived,
    timed_out_count: timedOut,
    error_count: errored,
    skipped_budget_count: skippedBudget,
    observation,
  };
}
