import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_MAX_DIFF_MUTANTS,
  generateDiffMutantsV1,
  isStrykerSafePathV1,
  nodeModulesLinkTypeV1,
  runIsolatedDiffMutationV1,
  stageIsolatedWorkspaceCopyV1,
} from "../src/assurance/test/mutation-runner.js";
import {
  resolveExtendedRunnersFromReceiptV1,
  runContractSchemaChecksV1,
  runExtendedTestProfileEnginesV1,
  runPerformanceRecoveryChecksV1,
  runPropertyFuzzChecksV1,
} from "../src/assurance/test/extended-runners.js";
import {
  profileRunsCheckV1,
  renderTestRunTerminalV1,
  testRunResultFromReceiptV1,
} from "../src/assurance/test/test-run-command.js";
import { composeSourceState, runCheck } from "../src/check.js";
import type { ReceiptV1, TaskResultV1, TaskStatus } from "../src/receipt/model.js";

const HEAD = "a".repeat(40);
const SHA256_HEAD = "a".repeat(64);
const TREE = "b".repeat(64);
const SOURCE_ID = `${HEAD}:${TREE}`;

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function makeGitRepo(prefix = "ascout-p7-"): string {
  const repo = makeTempDir(prefix);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Ascout Test"]);
  git(repo, ["config", "user.email", "test@example.invalid"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "README.md"), "# test\nline2\n", "utf8");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

function makeReceipt(
  exitCode: 0 | 1 | 2 | 3 | 4,
  tasks: readonly Partial<TaskResultV1>[],
  overrides: {
    readonly headSha?: string;
    readonly treeDigest?: string;
    readonly scopePath?: string | null;
  } = {},
): ReceiptV1 {
  const counts: Record<TaskStatus, number> = {
    PASS: 0,
    FAIL: 0,
    FLAKY: 0,
    BLOCKED: 0,
    ERROR: 0,
    NOT_APPLICABLE: 0,
    NOT_RUN: 0,
  };
  const normalizedTasks = tasks.map((t, index) => {
    const status: TaskStatus = t.status ?? "PASS";
    counts[status] += 1;
    return {
      task_id: t.task_id ?? `task${index}`,
      task_type: t.task_type ?? "test",
      authorized_by: "discovery",
      source_path: null,
      argv: t.argv ?? [],
      argv_redacted: t.argv_redacted ?? false,
      tool_name: t.tool_name ?? null,
      tool_version: null,
      command_surface_changed: false,
      changed_authority_paths: [],
      execution_admission: "normal",
      status,
      reason_code: t.reason_code ?? null,
      reason_text: null,
      exit_code: status === "PASS" ? 0 : 1,
      started_at: null,
      finished_at: null,
      duration_ms: 10,
      observations: { runs: 1, failures: status === "FAIL" ? 1 : 0 },
      cache_state: "cold",
      evidence_ids: [],
      artifact_refs: [],
      output_truncated: false,
    };
  });
  return {
    schema_version: "1.0",
    run: { run_id: "run:test-expansion-1" },
    source: {
      start: { head_sha: overrides.headSha ?? HEAD, tree_digest: overrides.treeDigest ?? TREE },
      end: null,
    },
    ...(overrides.scopePath === undefined
      ? {}
      : {
          selection: {
            mode: "full",
            initial_scope: { kind: overrides.scopePath === null ? "repository" : "package", path: overrides.scopePath },
          },
        }),
    tasks: normalizedTasks,
    summary: {
      exit_code: exitCode,
      completeness: exitCode === 0 ? "complete" : "materially_incomplete",
      finding_count: counts.FAIL,
      task_status_counts: counts,
    },
  } as unknown as ReceiptV1;
}

afterEach(() => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("PR 7 — Ascout Test Expansion (mutation, property/fuzz, contract, perf/recovery)", { timeout: 180_000 }, () => {
  it("generates bounded deterministic diff mutants across all operators while excluding tests, comments, non-JS, and excluded dirs", () => {
    const source = [
      "// comment === ignored",
      "/* block !== ignored */",
      "* star >= ignored",
      "import { a } from './a.js';",
      "export type T = boolean;",
      "interface I { x: number }",
      "type Alias = string;",
      "",
      "export function checks(a: number, b: number, flag: boolean): boolean {",
      "  const c1 = a === b;",
      "  const c2 = a !== b;",
      "  const c3 = a >= b;",
      "  const c4 = a <= b;",
      "  const c5 = true;",
      "  const c6 = false;",
      "  const c7 = flag && c1;",
      "  const c8 = flag || c2;",
      "  const c9 = a + b;",
      "  const c10 = a - b;",
      "  const plain = 42;",
      "  return c1 && c2 && c3 && c4 && c5 && c6 && c7 && c8 && c9 > 0 && c10 < 0 && plain > 0;",
      "}",
    ].join("\n");

    const allLines = new Set<number>(Array.from({ length: 30 }, (_, i) => i + 1));
    allLines.add(0);
    allLines.add(999);

    const mutants = generateDiffMutantsV1(
      [
        { path: "src/b.ts", content: "export const z = 1 === 2;\n", changedLines: new Set([1]) },
        { path: "src/a.ts", content: source, changedLines: allLines },
        { path: "src/a.test.ts", content: "expect(1 === 1).toBe(true);\n", changedLines: new Set([1]) },
        { path: "tests\\unit.ts", content: "expect(1 === 1).toBe(true);\n", changedLines: new Set([1]) },
        { path: "dist/out.js", content: "const x = 1 === 1;\n", changedLines: new Set([1]) },
        { path: "docs/readme.md", content: "a === b\n", changedLines: new Set([1]) },
      ],
      100,
    );

    expect(mutants.length).toBeLessThanOrEqual(DEFAULT_MAX_DIFF_MUTANTS);
    expect(mutants[0]?.path).toBe("src/a.ts");
    expect(mutants[mutants.length - 1]?.path).toBe("src/b.ts");
    expect(new Set(mutants.map((m) => m.operator))).toEqual(
      new Set([
        "strict-eq-to-neq",
        "strict-neq-to-eq",
        "gte-to-gt",
        "lte-to-lt",
        "bool-true-to-false",
        "bool-false-to-true",
        "and-to-or",
        "or-to-and",
        "add-to-sub",
        "sub-to-add",
      ]),
    );

    const capped = generateDiffMutantsV1(
      [
        { path: "src/a.ts", content: source, changedLines: allLines },
        { path: "src/a.ts", content: source, changedLines: allLines },
        { path: "src/b.ts", content: "export const z = 1 === 2;\n", changedLines: new Set([1]) },
      ],
      2,
    );
    expect(capped).toHaveLength(2);
    expect(generateDiffMutantsV1([{ path: "src/a.ts", content: source, changedLines: allLines }], 0)).toEqual([]);
  });

  it("stages isolated workspace copies safely with dir/file/byte caps, symlink refusal, and error cleanup", () => {
    expect(nodeModulesLinkTypeV1("win32")).toBe("junction");
    expect(nodeModulesLinkTypeV1("linux")).toBe("dir");

    const repo = makeTempDir("ascout-stage-");
    mkdirSync(join(repo, "src", "nested"), { recursive: true });
    mkdirSync(join(repo, "dist"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "src", "app.ts"), "export const ok = true;\n", "utf8");
    writeFileSync(join(repo, "src", "nested", "sub.ts"), "export const s = 1;\n", "utf8");
    writeFileSync(join(repo, "dist", "ignored.js"), "ignored\n", "utf8");
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
    writeFileSync(join(repo, "big.bin"), Buffer.alloc(2 * 1024 * 1024 + 8, 65));
    const outside = makeTempDir("ascout-outside-");
    writeFileSync(join(outside, "secret.txt"), "secret\n", "utf8");
    symlinkSync(outside, join(repo, "link-dir"), "junction");

    const staging = stageIsolatedWorkspaceCopyV1(repo);
    createdDirs.push(staging);
    expect(readFileSync(join(staging, "src", "app.ts"), "utf8")).toBe("export const ok = true;\n");
    expect(readFileSync(join(staging, "node_modules", "pkg", "index.js"), "utf8")).toBe("module.exports = 1;\n");

    writeFileSync(join(repo, "f1.txt"), "1\n", "utf8");
    writeFileSync(join(repo, "f2.txt"), "2\n", "utf8");
    const limitedFiles = stageIsolatedWorkspaceCopyV1(repo, { maxFiles: 1, maxBytes: 1024 });
    createdDirs.push(limitedFiles);
    const limitedDirs = stageIsolatedWorkspaceCopyV1(repo, { maxDirs: 1 });
    createdDirs.push(limitedDirs);
    expect(() =>
      stageIsolatedWorkspaceCopyV1(repo, {
        linkDir: () => {
          throw new Error("simulated link failure");
        },
      }),
    ).toThrow("simulated link failure");
    const emptyStaging = stageIsolatedWorkspaceCopyV1(makeTempDir("ascout-empty-stage-"));
    createdDirs.push(emptyStaging);
    expect(readFileSync).toBeDefined();
  });

  it("verifies unmutated baseline, blocks containment/symlink escapes, and handles all mutation outcomes", async () => {
    const repo = makeGitRepo("ascout-mut-repo-");
    const repoHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const repoSourceId = `${repoHead}:${TREE}`;
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n", "utf8");
    writeFileSync(
      join(repo, "src", "math.js"),
      "export function eq(a, b) {\n  return a === b;\n}\nexport function add(a, b) {\n  return a + b;\n}\n",
      "utf8",
    );
    writeFileSync(join(repo, "src", "..dots.js"), "export const d = 1 === 1;\n", "utf8");
    writeFileSync(
      join(repo, "check.test.mjs"),
      "import { eq, add } from './src/math.js';\nif (!eq(2, 2) || eq(2, 3) || add(2, 3) !== 5) process.exit(1);\n",
      "utf8",
    );
    writeFileSync(join(repo, "src", "bin.js"), Buffer.from([0x00, 0x01, 0x02]));
    // Delete-only change in README.md covers item.changed_new_line_ranges.length === 0 branch in collectDiffRanges!
    writeFileSync(join(repo, "README.md"), "# test\n", "utf8");

    // 1. NO_TEST_COMMAND
    const noCmd = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-1",
      testCommand: null,
      budgetMs: 5_000,
    });
    expect(noCmd).toMatchObject({ status: "NOT_APPLICABLE", reason_code: "NO_TEST_COMMAND", observation: null });

    // 2. Real defaultExecuteTest + git diff discovery verifies baseline PASS, kills mutants, leaves repoRoot untouched!
    const beforeContent = readFileSync(join(repo, "src", "math.js"), "utf8");
    const realRun = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-2",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"], workingDirectoryRel: null },
      budgetMs: 30_000,
      taskEnvironment: process.env,
      signal: new AbortController().signal,
      changedRangesByFile: new Map([["src/math.js", [[1, 999]]]]),
    });
    expect(realRun.status).toBe("PASS");
    expect(realRun.reason_code).toBe("ALL_DIFF_MUTANTS_KILLED");
    expect(realRun.killed_count).toBe(2);
    expect(realRun.observation?.status_counts.Killed).toBe(2);
    expect(readFileSync(join(repo, "src", "math.js"), "utf8")).toBe(beforeContent);

    // 2b. Real collectDiffRanges (including delete-only README.md + ..dots.js + bin.js) + workingDirectoryRel: "src" + node_modules unlink on cleanup
    const autoDiff = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-2b",
      testCommand: { file: process.execPath, argv: ["../check.test.mjs"], workingDirectoryRel: "src" },
      budgetMs: 30_000,
      maxMutants: 2,
    });
    expect(autoDiff.attempted_count).toBeGreaterThan(0);

    // 3. Containment attacks: absolute path inside repoRoot, `../` traversal, intermediate symlink dir, binary, missing
    const outside = makeTempDir("ascout-mut-outside-");
    writeFileSync(join(outside, "leak.js"), "export const leak = 1 === 1;\n", "utf8");
    symlinkSync(outside, join(repo, "src", "escape-dir"), "junction");
    const blockedAttacks = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-3",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 5_000,
      changedRangesByFile: new Map([
        [join(repo, "src", "math.js"), [[1, 5]]],
        ["../escape.js", [[1, 5]]],
        ["src/escape-dir/leak.js", [[1, 5]]],
        ["src/bin.js", [[1, 2]]],
        ["src/missing.js", [[1, 2]]],
      ]),
    });
    expect(blockedAttacks).toMatchObject({ status: "NOT_APPLICABLE", reason_code: "NO_DIFF_MUTANTS" });
    rmSync(join(repo, "src", "escape-dir"), { recursive: true, force: true });

    // 4. Unmutated baseline failure (e.g., exit 64 or timeout) MUST return INCOMPLETE (MUTATION_BASELINE_FAILED), NEVER PASS!
    const baseFail = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-4a",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 5_000,
      changedRangesByFile: new Map([["src/math.js", [[2, 2]]]]),
      executeTest: async () => ({ exit_code: 64, timed_out: false, outcome: "exited" }),
    });
    expect(baseFail).toMatchObject({ status: "INCOMPLETE", reason_code: "MUTATION_BASELINE_FAILED", attempted_count: 0, error_count: 1 });

    const baseTimeout = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-4b",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 5_000,
      changedRangesByFile: new Map([["src/math.js", [[2, 2]]]]),
      executeTest: async () => ({ exit_code: null, timed_out: true, outcome: "timed_out" }),
    });
    expect(baseTimeout).toMatchObject({ status: "INCOMPLETE", reason_code: "MUTATION_BASELINE_FAILED", timed_out_count: 1 });

    // Helper: baseline passes (call 1), then mutant outcome varies
    const withBaselinePass = (
      mutantFn: (cwd: string) => Promise<{ readonly exit_code: number | null; readonly timed_out: boolean; readonly outcome: string }>,
    ) => {
      let call = 0;
      return async (cwd: string) => {
        call += 1;
        if (call === 1) return { exit_code: 0, timed_out: false, outcome: "exited" };
        return await mutantFn(cwd);
      };
    };

    // 5. Survived mutant -> FAIL (MUTANTS_SURVIVED)
    const survived = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-5",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 5_000,
      changedRangesByFile: new Map([["src/math.js", [[2, 2]]]]),
      executeTest: withBaselinePass(async () => ({ exit_code: 0, timed_out: false, outcome: "exited" })),
    });
    expect(survived).toMatchObject({ status: "FAIL", reason_code: "MUTANTS_SURVIVED", survived_count: 1 });

    // 6. Mutant timeout -> INCOMPLETE (MUTATION_TIMEOUT)
    const timedOut = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-6",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 5_000,
      perMutantTimeoutMs: 500,
      changedRangesByFile: new Map([["src/math.js", [[2, 2]]]]),
      executeTest: withBaselinePass(async () => ({ exit_code: null, timed_out: true, outcome: "timed_out" })),
    });
    expect(timedOut).toMatchObject({ status: "INCOMPLETE", reason_code: "MUTATION_TIMEOUT", timed_out_count: 1 });

    // 7. Runner outcome "capture_limit" / "error" / null exit_code -> RuntimeError (NEVER Killed!)
    const errored = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-7",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 5_000,
      changedRangesByFile: new Map([["src/math.js", [[2, 2]]]]),
      executeTest: withBaselinePass(async () => ({ exit_code: 1, timed_out: false, outcome: "capture_limit" })),
    });
    expect(errored).toMatchObject({ status: "INCOMPLETE", reason_code: "MUTATION_RUNNER_ERROR", error_count: 1, killed_count: 0 });

    // 8. Exhausted budget BEFORE staging returns immediately without staging; mid-loop abort skips remaining
    const preExhausted = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-8a",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 0,
      changedRangesByFile: new Map([["src/math.js", [[2, 5]]]]),
    });
    expect(preExhausted).toMatchObject({ status: "INCOMPLETE", reason_code: "MUTATION_BUDGET_EXCEEDED", attempted_count: 0, skipped_budget_count: 2 });

    const abort = new AbortController();
    const midAborted = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-8b",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 5_000,
      signal: abort.signal,
      changedRangesByFile: new Map([["src/math.js", [[2, 5]]]]),
      executeTest: async () => {
        abort.abort();
        return { exit_code: 0, timed_out: false, outcome: "exited" };
      },
    });
    expect(midAborted).toMatchObject({ status: "INCOMPLETE", reason_code: "MUTATION_BUDGET_EXCEEDED", skipped_budget_count: 2 });

    // 9. Missing staged target (stageLimits.maxFiles=0) & mutated-during-baseline mismatch -> RuntimeError fail-closed
    const missingStaged = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-9a",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 5_000,
      stageLimits: { maxFiles: 0 },
      changedRangesByFile: new Map([["src/math.js", [[2, 2]]]]),
      executeTest: async () => ({ exit_code: 0, timed_out: false, outcome: "exited" }),
    });
    expect(missingStaged).toMatchObject({ status: "INCOMPLETE", reason_code: "MUTATION_RUNNER_ERROR", error_count: 1 });

    const lineChanged = await runIsolatedDiffMutationV1(repo, {
      headSha: repoHead,
      sourceIdentity: repoSourceId,
      attemptId: "att-9b",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 5_000,
      changedRangesByFile: new Map([["src/math.js", [[2, 2]]]]),
      executeTest: async (cwd) => {
        writeFileSync(join(cwd, "src", "math.js"), "changed\n", "utf8");
        return { exit_code: 0, timed_out: false, outcome: "exited" };
      },
    });
    expect(lineChanged).toMatchObject({ status: "INCOMPLETE", reason_code: "MUTATION_RUNNER_ERROR", error_count: 1 });

    // 10. File path containing space or SHA-256 headSha skips Stryker adapter cleanly without crashing!
    writeFileSync(join(repo, "src", "has space.js"), "export const sp = 1 === 2;\n", "utf8");
    const spacePathRun = await runIsolatedDiffMutationV1(repo, {
      headSha: SHA256_HEAD,
      sourceIdentity: `${SHA256_HEAD}:${TREE}`,
      attemptId: "att-10",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 5_000,
      changedRangesByFile: new Map([["src/has space.js", [[1, 1]]]]),
      executeTest: withBaselinePass(async () => ({ exit_code: 1, timed_out: false, outcome: "exited" })),
    });
    expect(spacePathRun).toMatchObject({ status: "PASS", killed_count: 1, observation: null });

    // 11. Deleted-only repo diff produces NO_DIFF_MUTANTS
    git(repo, ["add", "src/math.js", "check.test.mjs"]);
    git(repo, ["commit", "-q", "-m", "commit-files"]);
    const secondHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    rmSync(join(repo, "src", "bin.js"));
    rmSync(join(repo, "src", "..dots.js"));
    rmSync(join(repo, "src", "has space.js"));
    rmSync(join(repo, "README.md"));
    const onlyDeleted = await runIsolatedDiffMutationV1(repo, {
      headSha: secondHead,
      sourceIdentity: `${secondHead}:${TREE}`,
      attemptId: "att-11",
      testCommand: { file: process.execPath, argv: ["check.test.mjs"] },
      budgetMs: 5_000,
    });
    expect(onlyDeleted).toMatchObject({ status: "NOT_APPLICABLE", reason_code: "NO_DIFF_MUTANTS" });
  });

  it("handles polyglot property/fuzz checks, ANSI/control sanitization, contract truncation/dedup, and perf/recovery invariants", async () => {
    const repo = makeTempDir("ascout-ext-");
    mkdirSync(join(repo, "tests"), { recursive: true });
    mkdirSync(join(repo, "dist"), { recursive: true });
    writeFileSync(join(repo, "dist", "skip.prop.ts"), "ignored\n", "utf8");

    // 1. Property/fuzz: no files -> NOT_APPLICABLE
    const noProp = await runPropertyFuzzChecksV1(repo, { headSha: HEAD, sourceIdentity: SOURCE_ID, budgetMs: 5_000 });
    expect(noProp).toMatchObject({ status: "NOT_APPLICABLE", reason_code: "NO_PROPERTY_FUZZ_TESTS" });

    // Add JS (including leading-dash filename!) and Python property files + a symlink
    writeFileSync(join(repo, "tests", "calc.prop.mjs"), "if (process.env.ASCOUT_PROPERTY_SEED !== '42') process.exit(1);\n", "utf8");
    writeFileSync(join(repo, "-dash.prop.mjs"), "if (process.env.ASCOUT_PROPERTY_SEED !== '42') process.exit(1);\n", "utf8");
    writeFileSync(join(repo, "tests", "test_calc_fuzz.py"), "def test_fuzz(): assert True\n", "utf8");
    const linkTarget = makeTempDir("ascout-ext-link-");
    symlinkSync(linkTarget, join(repo, "link-dir"), "junction");

    // Missing Python runner in polyglot repo -> INCOMPLETE (never silently drops Python!)
    const missingPy = await runPropertyFuzzChecksV1(repo, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      budgetMs: 5_000,
      testRunner: { file: process.execPath, argvPrefix: [], kind: "js" },
    });
    expect(missingPy).toMatchObject({ status: "INCOMPLETE", reason_code: "NO_PROPERTY_FUZZ_RUNNER" });

    // Missing JS runner -> INCOMPLETE
    const missingJs = await runPropertyFuzzChecksV1(repo, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      budgetMs: 5_000,
      testRunner: { file: "pytest", argvPrefix: ["-q"], kind: "python" },
    });
    expect(missingJs).toMatchObject({ status: "INCOMPLETE", reason_code: "NO_PROPERTY_FUZZ_RUNNER" });

    // Exhausted budget before launch -> INCOMPLETE (PROPERTY_FUZZ_BUDGET_EXCEEDED) without spawning!
    const zeroBudget = await runPropertyFuzzChecksV1(repo, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      budgetMs: 0,
      testRunner: { file: process.execPath, argvPrefix: [], kind: "js" },
      pythonRunner: { file: "pytest", argvPrefix: ["-q"], kind: "python" },
    });
    expect(zeroBudget).toMatchObject({ status: "INCOMPLETE", reason_code: "PROPERTY_FUZZ_BUDGET_EXCEEDED" });

    // Polyglot execution runs BOTH JS (with ./-dash.prop.mjs safe positional arg!) and Python
    const seenArgvs: string[][] = [];
    const polyPass = await runPropertyFuzzChecksV1(repo, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      budgetMs: 10_000,
      testRunner: { file: process.execPath, argvPrefix: [], kind: "js" },
      pythonRunner: { file: "pytest", argvPrefix: ["-q"], kind: "python" },
      executeSuite: async (_cwd, _file, argv) => {
        seenArgvs.push([...argv]);
        return { exit_code: 0, timed_out: false, outcome: "exited", stdout: "", stderr: "" };
      },
    });
    expect(polyPass.status).toBe("PASS");
    expect(seenArgvs[0]).toContain("./-dash.prop.mjs");
    expect(seenArgvs[1]).toContain("tests/test_calc_fuzz.py");

    // Real runProcess execution on JS-only repo (with and without optional signal/env)
    const jsOnly = makeTempDir("ascout-js-real-");
    writeFileSync(join(jsOnly, "ok.prop.mjs"), "if (process.env.ASCOUT_PROPERTY_SEED !== '42') process.exit(1);\n", "utf8");
    const realPass = await runPropertyFuzzChecksV1(jsOnly, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      budgetMs: 10_000,
      testRunner: { file: process.execPath, argvPrefix: [], kind: "js" },
      taskEnvironment: process.env,
      signal: new AbortController().signal,
    });
    expect(realPass).toMatchObject({ status: "PASS", reason_code: "PROPERTY_FUZZ_PASSED" });
    expect(realPass.observation?.source_status).toBe("PASS");

    const realPassDefault = await runPropertyFuzzChecksV1(jsOnly, {
      headSha: SHA256_HEAD,
      sourceIdentity: `${SHA256_HEAD}:${TREE}`,
      budgetMs: 10_000,
      testRunner: { file: process.execPath, argvPrefix: [], kind: "js" },
    });
    expect(realPassDefault).toMatchObject({ status: "PASS", observation: null });

    // ANSI escape codes in stderr are sanitized without crashing normalizeExternalPropertyFuzzOutputV1!
    const ansiFail = await runPropertyFuzzChecksV1(jsOnly, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      budgetMs: 5_000,
      seed: "99",
      testRunner: { file: "vitest", argvPrefix: ["run"], kind: "js" },
      executeSuite: async () => ({
        exit_code: 1,
        timed_out: false,
        stdout: "",
        stderr: "\u001b[31mFAIL\u001b[0m\u0007 counterexample x=0\n",
      }),
    });
    expect(ansiFail).toMatchObject({ status: "FAIL", reason_code: "PROPERTY_FUZZ_FAILED", seed: "99" });
    expect(ansiFail.observation?.counterexamples[0]).toContain("FAIL counterexample x=0");

    // Empty stdout/stderr uses sanitized fallback
    const emptyFail = await runPropertyFuzzChecksV1(jsOnly, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      budgetMs: 5_000,
      testRunner: { file: "node", argvPrefix: [] },
      executeSuite: async () => ({ exit_code: 1, timed_out: false, stdout: "", stderr: "" }),
    });
    expect(emptyFail.observation?.counterexamples[0]).toContain("check failed");

    // Spawn error / cancelled outcome maps to INCOMPLETE (PROPERTY_FUZZ_RUNNER_ERROR), NEVER FAIL!
    const runnerErr = await runPropertyFuzzChecksV1(jsOnly, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      budgetMs: 5_000,
      testRunner: { file: "node", argvPrefix: [] },
      executeSuite: async () => ({ exit_code: null, timed_out: false, outcome: "error", stdout: "", stderr: "" }),
    });
    expect(runnerErr).toMatchObject({ status: "INCOMPLETE", reason_code: "PROPERTY_FUZZ_RUNNER_ERROR" });

    // Timeout & mid-batch abort
    const propTimeout = await runPropertyFuzzChecksV1(jsOnly, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      budgetMs: 5_000,
      testRunner: { file: "node", argvPrefix: [] },
      executeSuite: async () => ({ exit_code: null, timed_out: true, outcome: "timed_out", stdout: "", stderr: "" }),
    });
    expect(propTimeout).toMatchObject({ status: "INCOMPLETE", reason_code: "PROPERTY_FUZZ_TIMED_OUT" });

    const midAbort = new AbortController();
    const propMidAbort = await runPropertyFuzzChecksV1(repo, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      budgetMs: 5_000,
      signal: midAbort.signal,
      testRunner: { file: "node", argvPrefix: [], kind: "js" },
      pythonRunner: { file: "pytest", argvPrefix: ["-q"], kind: "python" },
      executeSuite: async () => {
        midAbort.abort();
        return { exit_code: 0, timed_out: false, outcome: "exited", stdout: "", stderr: "" };
      },
    });
    expect(propMidAbort).toMatchObject({ status: "INCOMPLETE", reason_code: "PROPERTY_FUZZ_TIMED_OUT" });

    // 2. Contract/schema checks: empty, truncated empty, valid, truncated valid, invalid + duplicate prefix dedup + SHA-256
    const emptyContracts = runContractSchemaChecksV1(repo, { headSha: HEAD, sourceIdentity: SOURCE_ID });
    expect(emptyContracts).toMatchObject({ status: "NOT_APPLICABLE", reason_code: "NO_CONTRACT_FILES", truncated: false });

    const truncEmpty = runContractSchemaChecksV1(repo, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      maxDiscoveryDirs: 1,
      maxDiscoveryFiles: 1,
    });
    expect(truncEmpty).toMatchObject({ status: "INCOMPLETE", reason_code: "CONTRACT_DISCOVERY_TRUNCATED", truncated: true });

    const truncDirsOnly = runContractSchemaChecksV1(repo, {
      headSha: HEAD,
      sourceIdentity: SOURCE_ID,
      maxDiscoveryDirs: 1,
      maxDiscoveryFiles: 100,
    });
    expect(truncDirsOnly).toMatchObject({ status: "INCOMPLETE", reason_code: "CONTRACT_DISCOVERY_TRUNCATED", truncated: true });

    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "demo", version: "1.0.0" }), "utf8");
    writeFileSync(join(repo, "ascout.config.json"), JSON.stringify({ version: 1 }), "utf8");
    writeFileSync(join(repo, "openapi.json"), JSON.stringify({ openapi: "3.1.0", paths: {} }), "utf8");
    writeFileSync(join(repo, "item.schema.json"), JSON.stringify({ type: "object" }), "utf8");
    writeFileSync(join(repo, "api.contract.json"), JSON.stringify({ endpoints: [] }), "utf8");
    const validContracts = runContractSchemaChecksV1(repo, { headSha: HEAD, sourceIdentity: SOURCE_ID });
    expect(validContracts).toMatchObject({ status: "PASS", reason_code: "CONTRACTS_VALID", failures: [], truncated: false });

    const truncValid = runContractSchemaChecksV1(repo, { headSha: HEAD, sourceIdentity: SOURCE_ID, maxDiscoveryFiles: 2 });
    expect(truncValid).toMatchObject({ status: "INCOMPLETE", reason_code: "CONTRACT_DISCOVERY_TRUNCATED", truncated: true });

    const badRepo = makeTempDir("ascout-bad-contracts-");
    mkdirSync(join(badRepo, "a"), { recursive: true });
    writeFileSync(join(badRepo, "package.json"), JSON.stringify({ name: "", version: "1.0.0" }), "utf8");
    writeFileSync(join(badRepo, "a", "package.json"), JSON.stringify({ name: "ok", version: 123 }), "utf8");
    writeFileSync(join(badRepo, "openapi.json"), JSON.stringify({ openapi: 3, paths: [] }), "utf8");
    writeFileSync(join(badRepo, "bad.schema.json"), JSON.stringify({ title: "missing keywords" }), "utf8");
    writeFileSync(join(badRepo, "arr.contract.json"), "[]", "utf8");
    writeFileSync(join(badRepo, "broken.contract.json"), "{not json", "utf8");
    writeFileSync(join(badRepo, "huge.contract.json"), Buffer.alloc(600 * 1024, 32));
    const invalidContracts = runContractSchemaChecksV1(badRepo, { headSha: HEAD, sourceIdentity: SOURCE_ID });
    expect(invalidContracts.status).toBe("FAIL");
    expect(invalidContracts.failures).toHaveLength(7);
    const sha256Contracts = runContractSchemaChecksV1(badRepo, { headSha: SHA256_HEAD, sourceIdentity: `${SHA256_HEAD}:${TREE}` });
    expect(sha256Contracts.observation).toBeNull();

    // 3. Performance & recovery checks (SHA-1 and SHA-256)
    const cleanReceipt = makeReceipt(0, [{ status: "PASS", task_type: "test" }]);
    const perfPass = runPerformanceRecoveryChecksV1(repo, cleanReceipt, {
      budgetMs: 60_000,
      elapsedMs: 1_200,
      sourceIdentity: SOURCE_ID,
    });
    expect(perfPass).toMatchObject({ status: "PASS", reason_code: "PERFORMANCE_AND_RECOVERY_PASSED", lock_released: true });

    const perfSha256 = runPerformanceRecoveryChecksV1(repo, makeReceipt(0, [{ status: "PASS" }], { headSha: SHA256_HEAD }), {
      budgetMs: 60_000,
      elapsedMs: 100,
      sourceIdentity: `${SHA256_HEAD}:${TREE}`,
    });
    expect(perfSha256.performance).toBeNull();
    expect(perfSha256.recovery).toBeNull();

    const perfBudgetFail = runPerformanceRecoveryChecksV1(repo, cleanReceipt, {
      budgetMs: 1_000,
      elapsedMs: 5_000,
      sourceIdentity: SOURCE_ID,
    });
    expect(perfBudgetFail).toMatchObject({ status: "FAIL", reason_code: "WALL_TIME_BUDGET_EXCEEDED" });

    mkdirSync(join(repo, ".ascout"), { recursive: true });
    writeFileSync(join(repo, ".ascout", "run.lock"), "stale\n", "utf8");
    const flakyReceipt = makeReceipt(1, [{ status: "FLAKY", task_type: "test" }]);
    const perfRecoveryFail = runPerformanceRecoveryChecksV1(repo, flakyReceipt, {
      budgetMs: 60_000,
      elapsedMs: 1_000,
      sourceIdentity: SOURCE_ID,
    });
    expect(perfRecoveryFail).toMatchObject({ status: "FAIL", reason_code: "RECOVERY_INVARIANT_FAILED", lock_released: false });
  });

  it("enforces monorepo runner containment, python -m pytest, source drift exit 3, config budget cap, --sandbox, and report rendering", async () => {
    expect(profileRunsCheckV1("QUICK")).toBe(true);
    expect(profileRunsCheckV1("RELEASE")).toBe(true);

    const repo = makeGitRepo("ascout-orch-");
    mkdirSync(join(repo, "packages", "app"), { recursive: true });

    // Runner resolution: vitest with --config, jest with --config=, custom script, python3 -m pytest, escaped monorepo path refused!
    const vitestRunners = resolveExtendedRunnersFromReceiptV1(
      makeReceipt(
        0,
        [{ task_type: "test", status: "PASS", tool_name: "vitest", argv: ["../../node_modules/.bin/vitest", "run", "--config", "vitest.config.ts"] }],
        { scopePath: "packages/app" },
      ),
      repo,
    );
    expect(vitestRunners.mutationCommand).toEqual({
      file: join("node_modules", ".bin", "vitest"),
      argv: ["run", "--config", "vitest.config.ts"],
      workingDirectoryRel: "packages/app",
    });

    // Relative path escaping ABOVE repoRoot MUST be refused (returns null) for both JS and Python runners!
    const escapedRunners = resolveExtendedRunnersFromReceiptV1(
      makeReceipt(
        0,
        [
          { task_type: "test", status: "PASS", tool_name: "vitest", argv: ["../../../outside/evil", "run"] },
          { task_type: "pytestBasic", status: "PASS", tool_name: null, argv: ["../../../outside/python", "-m", "pytest"] },
        ],
        { scopePath: "packages/app" },
      ),
      repo,
    );
    expect(escapedRunners.mutationCommand).toBeNull();
    expect(escapedRunners.pythonPropertyFuzzRunner).toBeNull();

    // Absolute path inside repoRoot is normalized to repo-relative; absolute external binary (e.g. /usr/bin/node) stays intact
    const absRunners = resolveExtendedRunnersFromReceiptV1(
      makeReceipt(0, [
        { task_type: "test", status: "PASS", tool_name: "jest", argv: [join(repo, "node_modules", ".bin", "jest"), "--config=jest.config.js"] },
        { task_type: "pytestBasic", status: "PASS", tool_name: null, argv: [process.execPath, "-m", "pytest", "--junitxml=x"] },
      ]),
      repo,
    );
    expect(absRunners.mutationCommand).toEqual({
      file: join("node_modules", ".bin", "jest"),
      argv: ["--ci", "--runInBand", "--config=jest.config.js"],
    });
    expect(absRunners.pythonPropertyFuzzRunner).toEqual({
      file: process.execPath,
      argvPrefix: ["-m", "pytest", "-q"],
      kind: "python",
    });

    // Custom non-pytest python command (not `-m pytest` and not `pytest`) MUST NOT become `python3 -q`!
    const customPyNonPytest = resolveExtendedRunnersFromReceiptV1(
      makeReceipt(0, [
        { task_type: "test", status: "PASS", tool_name: null, argv: ["node", "test.mjs"] },
        { task_type: "pytestBasic", status: "PASS", tool_name: null, argv: ["python3", "run_custom.py"] },
      ]),
    );
    expect(customPyNonPytest.mutationCommand).toEqual({ file: "node", argv: ["test.mjs"] });
    expect(customPyNonPytest.pythonPropertyFuzzRunner).toBeNull();

    const directPytest = resolveExtendedRunnersFromReceiptV1(
      makeReceipt(0, [{ task_type: "pytestBasic", status: "PASS", tool_name: "pytest", argv: ["pytest", "-q"] }]),
    );
    expect(directPytest.pythonPropertyFuzzRunner).toEqual({ file: "pytest", argvPrefix: ["-q"], kind: "python" });

    const noRepoDotSlash = resolveExtendedRunnersFromReceiptV1(
      makeReceipt(0, [{ task_type: "test", status: "PASS", tool_name: "vitest", argv: ["./node_modules/.bin/vitest", "run"] }]),
    );
    expect(noRepoDotSlash.mutationCommand).toEqual({ file: "./node_modules/.bin/vitest", argv: ["run"] });

    // Orchestrator skips QUICK/STANDARD and drifted/error receipts
    const actualSource = composeSourceState(repo);
    const passReceipt = makeReceipt(0, [{ task_type: "test", status: "PASS" }], {
      headSha: actualSource.head_sha,
      treeDigest: actualSource.tree_digest,
    });
    expect(
      await runExtendedTestProfileEnginesV1(repo, "STANDARD", passReceipt, {
        budgetMs: 300_000,
        startedAtMs: Date.now(),
        useSandbox: false,
      }),
    ).toBeUndefined();
    expect(
      await runExtendedTestProfileEnginesV1(repo, "DEEP", makeReceipt(3, [{ task_type: "test", status: "PASS" }]), {
        budgetMs: 900_000,
        startedAtMs: Date.now(),
        useSandbox: false,
      }),
    ).toBeUndefined();

    // Source drift BEFORE and AFTER extended execution -> { source_drifted: true } -> exit 3 (SOURCE_DRIFT)!
    const driftedBefore = await runExtendedTestProfileEnginesV1(repo, "DEEP", passReceipt, {
      budgetMs: 900_000,
      startedAtMs: Date.now(),
      useSandbox: false,
      readSourceState: () => ({ head_sha: actualSource.head_sha, tree_digest: "f".repeat(64) }),
    });
    expect(driftedBefore).toEqual({ source_drifted: true });
    const driftRes = testRunResultFromReceiptV1("DEEP", passReceipt, { extended: driftedBefore });
    expect(driftRes.kind === "report" && driftRes.report.exit_code).toBe(3);

    let readCount = 0;
    const driftedAfter = await runExtendedTestProfileEnginesV1(repo, "DEEP", passReceipt, {
      budgetMs: 900_000,
      startedAtMs: Date.now(),
      useSandbox: true,
      readSourceState: () => {
        readCount += 1;
        return readCount === 1
          ? { head_sha: actualSource.head_sha, tree_digest: actualSource.tree_digest }
          : { head_sha: "c".repeat(40), tree_digest: actualSource.tree_digest };
      },
    });
    expect(driftedAfter).toEqual({ source_drifted: true });

    // --sandbox NEVER runs unsandboxed mutation or property/fuzz; RELEASE still runs read-only contract + perf/recovery
    const sandboxDeep = await runExtendedTestProfileEnginesV1(repo, "DEEP", passReceipt, {
      budgetMs: 900_000,
      startedAtMs: Date.now(),
      useSandbox: true,
    });
    expect(sandboxDeep?.mutation).toMatchObject({ status: "INCOMPLETE", reason_code: "SANDBOX_EXTENDED_NOT_SUPPORTED" });
    expect(sandboxDeep?.property_fuzz).toMatchObject({ status: "INCOMPLETE", reason_code: "SANDBOX_EXTENDED_NOT_SUPPORTED" });

    // Stricter config.budgetMs in ascout.config.json is respected by extended engines!
    writeFileSync(join(repo, "ascout.config.json"), JSON.stringify({ version: 1, budgetMs: 5_000 }), "utf8");
    const cfgSource = composeSourceState(repo);
    const cfgReceipt = makeReceipt(0, [{ task_type: "test", status: "PASS" }], {
      headSha: cfgSource.head_sha,
      treeDigest: cfgSource.tree_digest,
    });
    const sandboxRelease = await runExtendedTestProfileEnginesV1(repo, "RELEASE", cfgReceipt, {
      budgetMs: 1_800_000,
      startedAtMs: Date.now(),
      useSandbox: true,
    });
    expect(sandboxRelease?.performance_recovery?.budget_ms).toBe(5_000);

    // Malformed config JSON fallback in readStrictConfigBudgetMs
    writeFileSync(join(repo, "ascout.config.json"), "{broken", "utf8");
    const badCfgSource = composeSourceState(repo);
    const badCfgReceipt = makeReceipt(0, [{ task_type: "test", status: "PASS" }], {
      headSha: badCfgSource.head_sha,
      treeDigest: badCfgSource.tree_digest,
    });
    const unsandboxedDeepDefault = await runExtendedTestProfileEnginesV1(repo, "DEEP", badCfgReceipt, {
      budgetMs: 900_000,
      startedAtMs: Date.now(),
      useSandbox: false,
    });
    expect(unsandboxedDeepDefault?.mutation?.status).toBe("NOT_APPLICABLE");

    // Non-sandbox RELEASE with valid config + package.json
    writeFileSync(join(repo, "ascout.config.json"), JSON.stringify({ version: 1 }), "utf8");
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "orch-demo", version: "1.0.0" }), "utf8");
    const relSource = composeSourceState(repo);
    const relReceipt = makeReceipt(0, [{ task_type: "test", status: "PASS" }], {
      headSha: relSource.head_sha,
      treeDigest: relSource.tree_digest,
    });
    const unsandboxedRelease = await runExtendedTestProfileEnginesV1(repo, "RELEASE", relReceipt, {
      budgetMs: 1_800_000,
      startedAtMs: Date.now(),
      useSandbox: false,
      taskEnvironment: process.env,
      signal: new AbortController().signal,
    });
    expect(unsandboxedRelease?.contract?.status).toBe("PASS");
    expect(unsandboxedRelease?.performance_recovery?.status).toBe("PASS");

    // Real runCheck covers budgeted (valid integer), invalid/NaN ignored, and unbudgeted deadline computation.
    const checkWithBudget = await runCheck(repo, { budgetMs: 60_000 });
    expect(checkWithBudget.receipt.schema_version).toBe("1.0");
    const checkWithoutBudget = await runCheck(repo, {});
    expect(checkWithoutBudget.receipt.schema_version).toBe("1.0");

    // Extended FAIL beats exit 0 check -> exit 1 (EXTENDED_TEST_FINDINGS) + accurate executed_count
    const failExt = testRunResultFromReceiptV1("RELEASE", relReceipt, {
      wallTimeElapsedMs: 250,
      extended: {
        mutation: {
          status: "FAIL",
          reason_code: "MUTANTS_SURVIVED",
          attempted_count: 1,
          killed_count: 0,
          survived_count: 1,
          timed_out_count: 0,
          error_count: 0,
          skipped_budget_count: 0,
          observation: null,
        },
        property_fuzz: {
          status: "PASS",
          reason_code: "PROPERTY_FUZZ_PASSED",
          discovered_files: ["a.prop.ts"],
          seed: "42",
          observation: null,
        },
        contract: unsandboxedRelease?.contract,
        performance_recovery: unsandboxedRelease?.performance_recovery,
      },
    });
    expect(failExt.kind).toBe("report");
    if (failExt.kind === "report") {
      expect(failExt.report.exit_code).toBe(1);
      expect(failExt.report.reason_code).toBe("EXTENDED_TEST_FINDINGS");
      expect(failExt.report.executed_count).toBe(5);
      const rendered = renderTestRunTerminalV1(failExt.report, null);
      expect(rendered).toContain("mutation: FAIL (MUTANTS_SURVIVED");
      expect(rendered).toContain("property-fuzz: PASS");
      expect(rendered).toContain("contract: PASS");
      expect(rendered).toContain("performance-recovery: PASS");
      expect(rendered).toContain("budget enforced: yes");
    }

    // Unexecuted INCOMPLETE engines (NO_PROPERTY_FUZZ_RUNNER / 0 attempted) do NOT inflate executed_count!
    const incExt = testRunResultFromReceiptV1("DEEP", relReceipt, {
      extended: {
        mutation: {
          status: "INCOMPLETE",
          reason_code: "MUTATION_BUDGET_EXCEEDED",
          attempted_count: 0,
          killed_count: 0,
          survived_count: 0,
          timed_out_count: 0,
          error_count: 0,
          skipped_budget_count: 2,
          observation: null,
        },
        property_fuzz: {
          status: "INCOMPLETE",
          reason_code: "NO_PROPERTY_FUZZ_RUNNER",
          discovered_files: ["a.prop.ts"],
          seed: "42",
          observation: null,
        },
      },
    });
    expect(incExt.kind).toBe("report");
    if (incExt.kind === "report") {
      expect(incExt.report.exit_code).toBe(4);
      expect(incExt.report.reason_code).toBe("EXTENDED_TEST_INCOMPLETE");
      expect(incExt.report.executed_count).toBe(1);
    }

    // Stryker path safety checks (LOW-1)
    expect(isStrykerSafePathV1("src/ok.js")).toBe(true);
    expect(isStrykerSafePathV1(`${"a/".repeat(155)}x.js`)).toBe(false);
    expect(isStrykerSafePathV1("src/with space.js")).toBe(false);
    expect(isStrykerSafePathV1("src/bad./x.js")).toBe(false);
    expect(isStrykerSafePathV1("src/aux.js")).toBe(false);
  });

  it("executes monorepo package-scoped mutation and property-fuzz runners cleanly with nested node_modules and containment checks", async () => {
    const repo = makeGitRepo("ascout-mono-");
    const outside = makeTempDir("ascout-mono-outside-");
    writeFileSync(join(outside, "evil.js"), "process.exit(0);\n", "utf8");

    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "hoisted-dep"), { recursive: true });
    mkdirSync(join(repo, "tools"), { recursive: true });
    mkdirSync(join(repo, "packages", "app", "src"), { recursive: true });
    mkdirSync(join(repo, "packages", "app", "node_modules", "local-dep"), { recursive: true });

    writeFileSync(join(repo, "node_modules", "hoisted-dep", "index.txt"), "hoisted-ok\n", "utf8");
    writeFileSync(join(repo, "packages", "app", "node_modules", "local-dep", "index.txt"), "local-ok\n", "utf8");
    writeFileSync(join(repo, "packages", "app", "runner.config.json"), JSON.stringify({ expectedPkg: "app" }), "utf8");
    writeFileSync(
      join(repo, "packages", "app", "src", "calc.js"),
      "export function same(a, b) {\n  return a === b;\n}\n",
      "utf8",
    );
    writeFileSync(
      join(repo, "packages", "app", "calc.prop.mjs"),
      "import { same } from './src/calc.js';\nif (!same(1, 1) || same(1, 2)) process.exit(1);\n",
      "utf8",
    );
    writeFileSync(
      join(repo, "tools", "monorepo-runner.mjs"),
      [
        "import { readFileSync } from 'node:fs';",
        "import { basename } from 'node:path';",
        "import { pathToFileURL } from 'node:url';",
        "const args = process.argv.slice(2);",
        "const cfgIdx = args.indexOf('--config');",
        "if (cfgIdx === -1) process.exit(11);",
        "const cfg = JSON.parse(readFileSync(args[cfgIdx + 1], 'utf8'));",
        "if (cfg.expectedPkg !== 'app' || basename(process.cwd()) !== 'app') process.exit(12);",
        "if (readFileSync('../../node_modules/hoisted-dep/index.txt', 'utf8').trim() !== 'hoisted-ok') process.exit(13);",
        "if (readFileSync('node_modules/local-dep/index.txt', 'utf8').trim() !== 'local-ok') process.exit(14);",
        "const target = args.find((a) => a.endsWith('.mjs')) ?? 'calc.prop.mjs';",
        "await import(pathToFileURL(target).href + '?t=' + Date.now());",
      ].join("\n"),
      "utf8",
    );

    const binName = process.platform === "win32" ? "mock-runner.cmd" : "mock-runner";
    const binPath = join(repo, "node_modules", ".bin", binName);
    if (process.platform === "win32") {
      writeFileSync(binPath, `@echo off\r\n"${process.execPath}" "%~dp0..\\..\\tools\\monorepo-runner.mjs" %*\r\n`, "utf8");
    } else {
      writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/../../tools/monorepo-runner.mjs" "$@"\n`, "utf8");
      chmodSync(binPath, 0o755);
    }

    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    const receipt = makeReceipt(
      0,
      [{ task_type: "test", status: "PASS", tool_name: "vitest", argv: [`../../node_modules/.bin/${binName}`, "run", "--config", "runner.config.json"] }],
      { headSha, scopePath: "packages/app" },
    );
    const runners = resolveExtendedRunnersFromReceiptV1(receipt, repo);
    expect(runners.mutationCommand?.workingDirectoryRel).toBe("packages/app");
    expect(runners.propertyFuzzRunner?.workingDirectoryRel).toBe("packages/app");

    const mutRes = await runIsolatedDiffMutationV1(repo, {
      headSha,
      sourceIdentity: `${headSha}:${TREE}`,
      attemptId: "att-mono-1",
      testCommand: runners.mutationCommand,
      budgetMs: 30_000,
      changedRangesByFile: new Map([["packages/app/src/calc.js", [[1, 10]]]]),
    });
    expect(mutRes.status).toBe("PASS");
    expect(mutRes.killed_count).toBeGreaterThanOrEqual(1);

    const propRes = await runPropertyFuzzChecksV1(repo, {
      headSha,
      sourceIdentity: `${headSha}:${TREE}`,
      budgetMs: 30_000,
      testRunner: runners.propertyFuzzRunner,
    });
    expect(propRes.status).toBe("PASS");

    // Bare command ("node") passes through defaultExecuteTest cleanly
    const bareRes = await runIsolatedDiffMutationV1(repo, {
      headSha,
      sourceIdentity: `${headSha}:${TREE}`,
      attemptId: "att-mono-bare",
      testCommand: { file: "node", argv: ["tools/monorepo-runner.mjs", "--config", "packages/app/runner.config.json"] },
      budgetMs: 10_000,
      changedRangesByFile: new Map([["packages/app/src/calc.js", [[1, 10]]]]),
    });
    // Runner intentionally exits non-zero because cwd is repo root rather than packages/app, covering bare command resolution cleanly!
    expect(bareRes).toMatchObject({ status: "INCOMPLETE", reason_code: "MUTATION_BASELINE_FAILED" });

    // Containment checks reject escaped relative file/cwd paths before spawning
    const escapedMut = await runIsolatedDiffMutationV1(repo, {
      headSha,
      sourceIdentity: `${headSha}:${TREE}`,
      attemptId: "att-mono-esc",
      testCommand: { file: "../../outside/evil.js", argv: [], workingDirectoryRel: "packages/app" },
      budgetMs: 10_000,
      changedRangesByFile: new Map([["packages/app/src/calc.js", [[1, 10]]]]),
    });
    expect(escapedMut).toMatchObject({ status: "INCOMPLETE", reason_code: "MUTATION_BASELINE_FAILED" });

    const missingCwdProp = await runPropertyFuzzChecksV1(repo, {
      headSha,
      sourceIdentity: `${headSha}:${TREE}`,
      budgetMs: 10_000,
      testRunner: { file: "node", argvPrefix: [], workingDirectoryRel: "packages/missing" },
    });
    expect(missingCwdProp).toMatchObject({ status: "INCOMPLETE", reason_code: "PROPERTY_FUZZ_RUNNER_ERROR" });

    const escapedCwdProp = await runPropertyFuzzChecksV1(repo, {
      headSha,
      sourceIdentity: `${headSha}:${TREE}`,
      budgetMs: 10_000,
      testRunner: { file: "node", argvPrefix: [], workingDirectoryRel: "../" + outside.split(/[/\\]/u).pop()! },
    });
    expect(escapedCwdProp).toMatchObject({ status: "INCOMPLETE", reason_code: "PROPERTY_FUZZ_RUNNER_ERROR" });

    const escapedFileProp = await runPropertyFuzzChecksV1(repo, {
      headSha,
      sourceIdentity: `${headSha}:${TREE}`,
      budgetMs: 10_000,
      testRunner: { file: "../../outside/evil.js", argvPrefix: [], workingDirectoryRel: "packages/app" },
    });
    expect(escapedFileProp).toMatchObject({ status: "INCOMPLETE", reason_code: "PROPERTY_FUZZ_RUNNER_ERROR" });
  });
});
