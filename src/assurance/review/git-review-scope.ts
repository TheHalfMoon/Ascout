import { spawnSync } from "node:child_process";
import { extname } from "node:path";

import {
  readContainedWorktreeText,
  readGitHeadState,
  readStagedChangedPaths,
  readWorkingTreeComparison,
  trustedGitExecutable,
  type WorkingTreeComparison,
} from "../../git.js";
import {
  REVIEW_MAX_FILE_BYTES,
  REVIEW_MAX_FILES,
  SUPPORTED_REVIEW_EXTENSIONS,
  type DeterministicReviewFileInputV2,
  type ReviewChangedLineRangeV2,
  type ReviewScopeKindV2,
} from "./deterministic-review.js";

const GIT_SAFE_ARGS = [
  "-c", "core.fsmonitor=false",
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.pager=cat",
  "-c", "core.attributesfile=/dev/null",
  "-c", "core.autocrlf=false",
  "-c", "core.quotePath=false",
  "-c", "core.sshCommand=false",
  "-c", "core.askPass=",
  "-c", "core.gitProxy=",
  "-c", "core.alternateRefsCommand=",
  "-c", "credential.helper=",
  "-c", "protocol.allow=never",
  "-c", "color.ui=false",
  "-c", "color.diff=false",
  "-c", "diff.external=",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
  "-c", "diff.relative=false",
  "-c", "submodule.recurse=false",
] as const;

const GIT_EMPTY_TREE_SHA1 = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT_EMPTY_TREE_SHA256 = "6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321";
const GIT_COMMIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const SAFE_GIT_REF = /^[A-Za-z0-9._/@^~-]{1,128}$/u;

export function isValidReviewGitRefV2(ref: string): boolean {
  return SAFE_GIT_REF.test(ref) && !ref.startsWith("-") && !ref.includes("..");
}

function hardenedScopeGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.toUpperCase().startsWith("GIT_")) env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  env.GIT_LITERAL_PATHSPECS = "1";
  env.NoDefaultCurrentDirectoryInExePath = "1";
  return env;
}

export interface SafeGitBufferResult {
  readonly ok: boolean;
  readonly spawnError: boolean;
  readonly bufferExceeded?: boolean;
  readonly stdout: Buffer;
}

export type SafeGitRunnerV2 = (
  repositoryRoot: string,
  args: readonly string[],
) => SafeGitBufferResult;

export function defaultRunSafeGitBufferV2(
  repositoryRoot: string,
  args: readonly string[],
  resolveGit: (root: string) => string | null = trustedGitExecutable,
): SafeGitBufferResult {
  const gitBin = resolveGit(repositoryRoot);
  if (gitBin === null) {
    throw new Error("Unable to locate a trusted Git executable outside the repository.");
  }
  const result = spawnSync(gitBin, ["--literal-pathspecs", ...GIT_SAFE_ARGS, ...args], {
    cwd: repositoryRoot,
    encoding: "buffer",
    shell: false,
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
    env: hardenedScopeGitEnv(),
  });
  const spawnError = result.error !== undefined || result.signal !== null;
  const errCode = (result.error as NodeJS.ErrnoException | undefined)?.code;
  return {
    ok: !spawnError && result.status === 0,
    spawnError,
    bufferExceeded: errCode === "ENOBUFS",
    stdout: Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0),
  };
}

function requireSafeGitBuffer(
  repositoryRoot: string,
  args: readonly string[],
  errorMessage: string,
  runGit: SafeGitRunnerV2,
): Buffer {
  const result = runGit(repositoryRoot, args);
  if (!result.ok) {
    throw new Error(errorMessage);
  }
  return result.stdout;
}

function resolveGitCommitRef(
  repositoryRoot: string,
  ref: string,
  runGit: SafeGitRunnerV2,
): string {
  if (!isValidReviewGitRefV2(ref)) {
    throw new Error(`Invalid Git ref for review scope: ${JSON.stringify(ref)}`);
  }
  const stdout = requireSafeGitBuffer(
    repositoryRoot,
    ["rev-parse", "--verify", `${ref}^{commit}`],
    `Unable to resolve Git commit ${JSON.stringify(ref)}.`,
    runGit,
  );
  const resolved = stdout.toString("utf8").trim();
  if (!GIT_COMMIT_OID.test(resolved)) {
    throw new Error(`Resolved Git commit for ${JSON.stringify(ref)} is not a valid commit ID.`);
  }
  return resolved;
}

function isSupportedReviewPath(filePath: string): boolean {
  return SUPPORTED_REVIEW_EXTENSIONS.has(extname(filePath).toLowerCase());
}

type GitBlobReadV2 =
  | { readonly kind: "ok"; readonly text: string }
  | { readonly kind: "oversized" }
  | { readonly kind: "binary" }
  | { readonly kind: "missing" };

function readGitBlob(
  repositoryRoot: string,
  revSpec: string,
  runGit: SafeGitRunnerV2,
): GitBlobReadV2 {
  const sizeOut = runGit(repositoryRoot, ["cat-file", "-s", revSpec]);
  if (sizeOut.spawnError) {
    throw new Error(`Git failed while inspecting blob size for ${revSpec}.`);
  }
  if (!sizeOut.ok) return { kind: "missing" };
  const byteSize = Number(sizeOut.stdout.toString("utf8").trim());
  if (!Number.isFinite(byteSize) || byteSize > REVIEW_MAX_FILE_BYTES) return { kind: "oversized" };
  const out = requireSafeGitBuffer(
    repositoryRoot,
    ["cat-file", "-p", revSpec],
    `Git failed while reading blob ${revSpec}.`,
    runGit,
  );
  if (out.byteLength > REVIEW_MAX_FILE_BYTES) return { kind: "oversized" };
  if (out.subarray(0, 8000).includes(0)) return { kind: "binary" };
  return { kind: "ok", text: out.toString("utf8") };
}

function readGitBlobText(repositoryRoot: string, revSpec: string, runGit: SafeGitRunnerV2): string | null {
  const blob = readGitBlob(repositoryRoot, revSpec, runGit);
  return blob.kind === "ok" ? blob.text : null;
}

export function parseUnifiedAddedLineRangesV2(
  diffText: string,
  targetPath?: string,
): readonly ReviewChangedLineRangeV2[] {
  const ranges: ReviewChangedLineRangeV2[] = [];
  let active = targetPath === undefined;
  let inHeader = true;
  const expectedHeader = targetPath === undefined ? null : `+++ b/${targetPath}`;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHeader = true;
      if (expectedHeader !== null) active = false;
      continue;
    }
    if (inHeader && expectedHeader !== null && line.startsWith("+++ ")) {
      active = line === expectedHeader;
      continue;
    }
    if (!line.startsWith("@@ ")) continue;
    inHeader = false;
    if (!active) continue;
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (match === null) continue;
    const start = Number(match[1]!);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    if (count > 0) {
      ranges.push({ start_line: start, end_line: start + count - 1 });
    }
  }
  return ranges;
}

export interface ParsedGitDiffEntryV2 {
  readonly change_kind: string;
  readonly path: string;
  readonly previous_path?: string;
  readonly is_non_regular_mode?: boolean;
}

export function parseGitNameStatusZV2(raw: Buffer): readonly ParsedGitDiffEntryV2[] {
  const tokens = raw.toString("utf8").split("\0");
  const entries: ParsedGitDiffEntryV2[] = [];
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i];
    if (header === undefined || header.length === 0) break;
    i += 1;
    let status = header;
    let isNonRegular = false;
    if (header.startsWith(":")) {
      const parts = header.slice(1).split(" ");
      const dstMode = parts[1] ?? "";
      status = parts[4] ?? "";
      isNonRegular = dstMode === "120000" || dstMode === "160000";
    }
    const code = status[0];
    if (code === "R" || code === "C") {
      const previousPath = tokens[i] ?? "";
      const nextPath = tokens[i + 1] ?? "";
      i += 2;
      if (nextPath.length > 0 && previousPath.length > 0) {
        entries.push({
          change_kind: code === "R" ? "renamed" : "added",
          path: nextPath,
          previous_path: previousPath,
          ...(isNonRegular ? { is_non_regular_mode: true } : {}),
        });
      }
      continue;
    }
    const path = tokens[i] ?? "";
    i += 1;
    if (path.length === 0) continue;
    const changeKind =
      code === "A" ? "added" : code === "D" ? "deleted" : code === "T" ? "type_changed" : "modified";
    entries.push({
      change_kind: changeKind,
      path,
      ...(isNonRegular ? { is_non_regular_mode: true } : {}),
    });
  }
  return entries;
}

export interface ReviewScopeTargetV2 {
  readonly scope_kind: ReviewScopeKindV2;
  readonly base_ref: string;
  readonly head_ref: string | null;
  readonly head_sha: string;
  readonly files: readonly DeterministicReviewFileInputV2[];
}

function buildDeletedFileInput(path: string): DeterministicReviewFileInputV2 {
  return {
    path,
    change_kind: "deleted",
    line_semantics: "text",
    changed_new_line_ranges: [],
    content: null,
    base_content: null,
  };
}

function buildUnsupportedEntryInput(entry: {
  readonly change_kind: string;
  readonly path: string;
  readonly previous_path?: string;
}): DeterministicReviewFileInputV2 {
  return {
    path: entry.path,
    change_kind: entry.change_kind,
    ...(entry.previous_path === undefined ? {} : { previous_path: entry.previous_path }),
    line_semantics: "text",
    changed_new_line_ranges: [],
    content: null,
    base_content: null,
  };
}

function buildGitDiffEntryInput(
  repositoryRoot: string,
  entry: ParsedGitDiffEntryV2,
  contentSpec: string,
  baseSpec: string | null,
  diffArgs: readonly string[],
  diffErrorMessage: string,
  runGit: SafeGitRunnerV2,
): DeterministicReviewFileInputV2 {
  if (entry.change_kind === "deleted") {
    return buildDeletedFileInput(entry.path);
  }
  if (!isSupportedReviewPath(entry.path)) {
    return buildUnsupportedEntryInput(entry);
  }
  if (entry.change_kind === "type_changed" || entry.is_non_regular_mode === true) {
    return {
      path: entry.path,
      change_kind: entry.change_kind,
      ...(entry.previous_path === undefined ? {} : { previous_path: entry.previous_path }),
      line_semantics: "binary_or_non_line",
      changed_new_line_ranges: [],
      content: null,
      base_content: null,
    };
  }
  const blob = readGitBlob(repositoryRoot, contentSpec, runGit);
  if (blob.kind !== "ok") {
    return {
      path: entry.path,
      change_kind: entry.change_kind,
      ...(entry.previous_path === undefined ? {} : { previous_path: entry.previous_path }),
      line_semantics: blob.kind === "binary" ? "binary_or_non_line" : "text",
      changed_new_line_ranges: [],
      content: null,
      base_content: null,
    };
  }
  const baseContent = baseSpec === null ? null : readGitBlobText(repositoryRoot, baseSpec, runGit);
  const patchResult = runGit(repositoryRoot, diffArgs);
  if (!patchResult.ok) {
    if (patchResult.bufferExceeded === true) {
      return buildOmittedOverflowEntry(entry);
    }
    throw new Error(diffErrorMessage);
  }
  return {
    path: entry.path,
    change_kind: entry.change_kind,
    ...(entry.previous_path === undefined ? {} : { previous_path: entry.previous_path }),
    line_semantics: "text",
    changed_new_line_ranges: parseUnifiedAddedLineRangesV2(patchResult.stdout.toString("utf8"), entry.path),
    content: blob.text,
    base_content: baseContent,
  };
}

function buildStagedEntryInput(
  repositoryRoot: string,
  headSha: string,
  entry: ParsedGitDiffEntryV2,
  runGit: SafeGitRunnerV2,
): DeterministicReviewFileInputV2 {
  const basePath = entry.previous_path ?? entry.path;
  const diffPaths = entry.previous_path === undefined ? [entry.path] : [entry.previous_path, entry.path];
  return buildGitDiffEntryInput(
    repositoryRoot,
    entry,
    `:0:${entry.path}`,
    entry.change_kind === "added" ? null : `${headSha}:${basePath}`,
    [
      "diff",
      "--cached",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      "--find-renames",
      "-U0",
      headSha,
      "--",
      ...diffPaths,
    ],
    `Unable to inspect staged diff hunks for ${entry.path}.`,
    runGit,
  );
}

function buildOmittedOverflowEntry(entry: ParsedGitDiffEntryV2): DeterministicReviewFileInputV2 {
  return {
    path: entry.path,
    change_kind: entry.change_kind,
    ...(entry.previous_path === undefined ? {} : { previous_path: entry.previous_path }),
    line_semantics: "text",
    changed_new_line_ranges: [],
    content: null,
    base_content: null,
  };
}

function sortEntriesByPath(entries: readonly ParsedGitDiffEntryV2[]): readonly ParsedGitDiffEntryV2[] {
  return [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path, "utf8"), Buffer.from(b.path, "utf8")));
}

export function collectDeterministicReviewScopeV2(
  repositoryRoot: string,
  options: {
    readonly staged?: boolean;
    readonly commit?: string;
    readonly base?: string;
    readonly head?: string;
    readonly headSha?: string;
    readonly maxFiles?: number;
    readonly workingTreeComparison?: WorkingTreeComparison;
    readonly runGit?: SafeGitRunnerV2;
  } = {},
): ReviewScopeTargetV2 {
  const runGit = options.runGit ?? defaultRunSafeGitBufferV2;
  const maxFiles = options.maxFiles ?? REVIEW_MAX_FILES;
  const headShaCurrent = options.headSha ?? readGitHeadState(repositoryRoot).head_sha;

  if (options.commit !== undefined || options.base !== undefined) {
    const isCommit = options.commit !== undefined;
    const headSha = isCommit
      ? resolveGitCommitRef(repositoryRoot, options.commit!, runGit)
      : resolveGitCommitRef(repositoryRoot, options.head ?? "HEAD", runGit);
    const emptyTreeSha = headSha.length === 64 ? GIT_EMPTY_TREE_SHA256 : GIT_EMPTY_TREE_SHA1;
    let baseSha: string;
    if (isCommit) {
      const parentOut = runGit(repositoryRoot, ["rev-parse", "--verify", `${headSha}^`]);
      if (parentOut.spawnError) {
        throw new Error(`Git failed while resolving parent of commit ${headSha.slice(0, 12)}.`);
      }
      if (parentOut.ok) {
        const candidate = parentOut.stdout.toString("utf8").trim();
        if (!GIT_COMMIT_OID.test(candidate)) {
          throw new Error(`Resolved parent commit for ${headSha.slice(0, 12)} is not a valid commit ID.`);
        }
        baseSha = candidate;
      } else {
        baseSha = emptyTreeSha;
      }
    } else {
      baseSha = resolveGitCommitRef(repositoryRoot, options.base!, runGit);
    }

    const rawDiff = requireSafeGitBuffer(
      repositoryRoot,
      [
        "diff-tree",
        "--no-commit-id",
        "-r",
        "-z",
        "--find-renames",
        "--raw",
        baseSha,
        headSha,
      ],
      `Unable to compute committed diff between ${baseSha.slice(0, 12)} and ${headSha.slice(0, 12)}.`,
      runGit,
    );
    const entries = sortEntriesByPath(parseGitNameStatusZV2(rawDiff));
    const files: DeterministicReviewFileInputV2[] = entries.map((entry, index) => {
      if (index >= maxFiles) return buildOmittedOverflowEntry(entry);
      const basePath = entry.previous_path ?? entry.path;
      const diffPaths = entry.previous_path === undefined ? [entry.path] : [entry.previous_path, entry.path];
      return buildGitDiffEntryInput(
        repositoryRoot,
        entry,
        `${headSha}:${entry.path}`,
        entry.change_kind === "added" || baseSha === emptyTreeSha ? null : `${baseSha}:${basePath}`,
        [
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--no-textconv",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          "--find-renames",
          "-U0",
          baseSha,
          headSha,
          "--",
          ...diffPaths,
        ],
        `Unable to inspect diff hunks for ${entry.path}.`,
        runGit,
      );
    });
    return {
      scope_kind: isCommit ? "commit" : "range",
      base_ref: baseSha,
      head_ref: headSha,
      head_sha: headSha,
      files,
    };
  }

  if (options.staged === true) {
    const rawDiff = requireSafeGitBuffer(
      repositoryRoot,
      [
        "diff",
        "--cached",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "-z",
        "--find-renames",
        "--raw",
        headShaCurrent,
        "--",
      ],
      "Unable to inspect staged index diff.",
      runGit,
    );
    const entries = sortEntriesByPath(parseGitNameStatusZV2(rawDiff));
    return {
      scope_kind: "staged_vs_head",
      base_ref: headShaCurrent,
      head_ref: null,
      head_sha: headShaCurrent,
      files: entries.map((entry, index) =>
        index >= maxFiles
          ? buildOmittedOverflowEntry(entry)
          : buildStagedEntryInput(repositoryRoot, headShaCurrent, entry, runGit),
      ),
    };
  }

  const comparison =
    options.workingTreeComparison ?? readWorkingTreeComparison(repositoryRoot, headShaCurrent);
  const orderedWorktree = [
    ...comparison.changed_files.filter((item) => item.change_kind !== "untracked"),
    ...comparison.changed_files.filter((item) => item.change_kind === "untracked"),
  ];
  const files: DeterministicReviewFileInputV2[] = [];
  const seenPaths = new Set<string>();
  const previousPaths = new Set<string>();

  for (const changed of orderedWorktree) {
    if (seenPaths.has(changed.path)) continue;
    seenPaths.add(changed.path);
    if (changed.previous_path !== undefined) previousPaths.add(changed.previous_path);
    if (files.length >= maxFiles) {
      files.push(buildOmittedOverflowEntry(changed));
      continue;
    }
    if (changed.change_kind === "deleted") {
      files.push(buildDeletedFileInput(changed.path));
      continue;
    }
    const mappedRanges = changed.changed_new_line_ranges.map(([start_line, end_line]) => ({
      start_line,
      end_line,
    }));
    if (!isSupportedReviewPath(changed.path) || changed.line_semantics !== "text") {
      files.push({
        path: changed.path,
        change_kind: changed.change_kind,
        ...(changed.previous_path === undefined ? {} : { previous_path: changed.previous_path }),
        line_semantics: changed.line_semantics === "text" ? "text" : "binary_or_non_line",
        changed_new_line_ranges: mappedRanges,
        content: null,
        base_content: null,
      });
      continue;
    }
    const content = readContainedWorktreeText(repositoryRoot, changed.path, REVIEW_MAX_FILE_BYTES);
    const basePath = changed.previous_path ?? changed.path;
    const baseContent =
      changed.change_kind === "added" || changed.change_kind === "untracked"
        ? null
        : readGitBlobText(repositoryRoot, `${headShaCurrent}:${basePath}`, runGit);
    files.push({
      path: changed.path,
      change_kind: changed.change_kind,
      ...(changed.previous_path === undefined ? {} : { previous_path: changed.previous_path }),
      line_semantics: "text",
      changed_new_line_ranges: mappedRanges,
      content,
      base_content: baseContent,
    });
  }

  for (const staged of readStagedChangedPaths(repositoryRoot, headShaCurrent)) {
    if (seenPaths.has(staged.path) || previousPaths.has(staged.path)) continue;
    seenPaths.add(staged.path);
    const entry =
      files.length >= maxFiles
        ? buildOmittedOverflowEntry(staged)
        : buildStagedEntryInput(repositoryRoot, headShaCurrent, staged, runGit);
    files.push({ ...entry, staged_only: true });
  }

  return {
    scope_kind: "working_tree_vs_head",
    base_ref: headShaCurrent,
    head_ref: null,
    head_sha: headShaCurrent,
    files,
  };
}
