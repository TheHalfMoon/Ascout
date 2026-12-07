import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ASCOUT_REVIEW_ENGINE_ID,
  extractExportedNamesV2,
  extractSwitchCaseLabelV2,
  inspectJsonTextV2,
  renderDeterministicReviewJsonV2,
  renderDeterministicReviewTerminalV2,
  REVIEW_MAX_FILE_BYTES,
  REVIEW_MAX_FILES,
  REVIEW_WORKING_TREE_SCOPE_STATEMENT,
  runDeterministicReviewV2,
  stripJsCommentsAndStringsV2,
  stripPythonCommentsAndStringsV2,
  stripRustCommentsAndStringsV2,
  type DeterministicReviewFileInputV2,
} from "../src/assurance/review/deterministic-review.js";
import {
  collectDeterministicReviewScopeV2,
  defaultRunSafeGitBufferV2,
  isValidReviewGitRefV2,
  parseGitNameStatusZV2,
  parseUnifiedAddedLineRangesV2,
} from "../src/assurance/review/git-review-scope.js";
import { CliUsageError, parseCliArgs, runCli, runReview, usageText } from "../src/cli.js";
import { computeReviewV1 } from "../src/command-functions.js";
import { collectPrEvidenceV1, extractDeterministicReviewPrFindingsV1 } from "../src/github/collect.js";

const roots: string[] = [];
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
};

function makeDir(prefix = "ascout-review-det-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd, env: GIT_ENV, windowsHide: true, encoding: "utf8" }).trim();
}

function makeGitRepo(): string {
  const root = makeDir("ascout-review-repo-");
  git(root, ["init", "-q"]);
  git(root, ["config", "user.name", "Ascout Review Test"]);
  git(root, ["config", "user.email", "review@example.invalid"]);
  git(root, ["config", "commit.gpgsign", "false"]);
  git(root, ["config", "core.autocrlf", "false"]);
  writeFileSync(join(root, "src.ts"), "export function keepMe(): number {\n  return 1;\n}\n");
  writeFileSync(join(root, "data.json"), "{\"ok\": true}\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-q", "-m", "initial"]);
  return root;
}

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Ascout deterministic review engine (engine:ascout-review-core)", () => {
  it("strips comments/strings accurately, inspects JSON syntax & duplicate keys, and extracts exports", () => {
    const src = [
      "// eval('comment')",
      "/* multi",
      "   eval('block') */",
      "const a = 'eval(\\'escaped\\')';",
      "const b = \"new Function(\\\"x\\\")\";",
      "const c = `line1\\",
      "line2",
      "line3 ${ok ? \"eval(str)\" : eval(x) + { k: 1 }.k}`;",
      "const fn = () => /`/u;",
      "function rx() { return /`/u; }",
      "const re = /[\\`a\\/]don't/gu;",
      "const div = 10 / 2;",
      "export async function alpha() {}",
      "export const beta = 1;",
    ].join("\n");
    const stripped = stripJsCommentsAndStringsV2(src);
    expect(stripped.split("\n")).toHaveLength(src.split("\n").length);
    expect(stripped).toContain("eval(x)");
    expect(stripped).not.toContain("eval(str)");
    expect(stripped).not.toContain("Function");
    expect(stripped).toContain("export async function alpha()");
    expect(stripJsCommentsAndStringsV2('"unterminated\nconst ok = 1;')).toContain("const ok = 1;");
    expect(stripJsCommentsAndStringsV2('"line\\\ncont"\nconst z = 1;')).toContain("const z = 1;");
    expect([...extractExportedNamesV2(src)].sort()).toEqual(["alpha", "beta"]);
    expect(stripPythonCommentsAndStringsV2('a = "x\\\ny\\"z"\nb = """m\nn"""\nc = "p\nq"\n# c\nz = 1')).toContain("z = 1");

    expect(extractSwitchCaseLabelV2('  case "engine:a\\"b":')).toBe('"engine:a\\"b"');
    expect(extractSwitchCaseLabelV2("  case 42:")).toBe("42");
    expect(extractSwitchCaseLabelV2("/* c */ case 'a':")).toBeNull();
    expect(extractSwitchCaseLabelV2('  case "unclosed')).toBeNull();
    expect(extractSwitchCaseLabelV2("  case   :")).toBeNull();

    expect(inspectJsonTextV2('{"a": [1, "x\\"y"], "b": {"c": true}}')).toBeNull();
    expect(inspectJsonTextV2("{broken")?.line).toBe(1);
    const dup = inspectJsonTextV2('{\n  "k": 1,\n  "k": 2\n}');
    expect(dup).toEqual({ line: 3, message: 'Duplicate JSON object key "k".' });

    expect(isValidReviewGitRefV2("HEAD~1")).toBe(true);
    expect(isValidReviewGitRefV2("-bad")).toBe(false);
    expect(isValidReviewGitRefV2("a..b")).toBe(false);
    expect(isValidReviewGitRefV2("HEAD:file")).toBe(false);
    expect(
      parseUnifiedAddedLineRangesV2("diff --git a/x.ts b/x.ts\n@@ -1,2 +3,4 @@\n@@ malformed\n@@ -5 +9,0 @@\n@@ -1 +12 @@\nnot a hunk"),
    ).toEqual([
      { start_line: 3, end_line: 6 },
      { start_line: 12, end_line: 12 },
    ]);
    // Added line starting with "++ " inside a hunk ("+++ counter;") must NOT disable subsequent hunks!
    expect(
      parseUnifiedAddedLineRangesV2(
        [
          "diff --git a/other.ts b/other.ts",
          "+++ b/other.ts",
          "@@ -1 +1 @@",
          "+other",
          "diff --git a/target.ts b/target.ts",
          "+++ b/target.ts",
          "@@ -1 +2 @@",
          "+++ counter;",
          "@@ -10 +15,2 @@",
          "+eval(x);",
        ].join("\n"),
        "target.ts",
      ),
    ).toEqual([
      { start_line: 2, end_line: 2 },
      { start_line: 15, end_line: 16 },
    ]);
    expect(
      parseUnifiedAddedLineRangesV2(
        "diff --git a/other.ts b/other.ts\n+++ b/other.ts\n@@ -1 +99 @@\ndiff --git a/target.ts b/target.ts\n+++ b/target.ts\n@@ -1 +5,2 @@\n",
        "target.ts",
      ),
    ).toEqual([{ start_line: 5, end_line: 6 }]);
    const rawStatus = Buffer.from(
      ["A", "add.ts", "D", "del.ts", "T", "type.ts", "M", "mod.ts", "R100", "old.ts", "new.ts", "C100", "src.ts", "copy.ts", ":short", "x.ts", "R100", "onlyold.ts", "", "M", "", "R100"].join("\0"),
      "utf8",
    );
    expect(parseGitNameStatusZV2(rawStatus)).toEqual([
      { change_kind: "added", path: "add.ts" },
      { change_kind: "deleted", path: "del.ts" },
      { change_kind: "type_changed", path: "type.ts" },
      { change_kind: "modified", path: "mod.ts" },
      { change_kind: "renamed", path: "new.ts", previous_path: "old.ts" },
      { change_kind: "added", path: "copy.ts", previous_path: "src.ts" },
      { change_kind: "modified", path: "x.ts" },
    ]);
    // Truncated single-path status token at buffer end exercises tokens[i] ?? "".
    expect(parseGitNameStatusZV2(Buffer.from("M", "utf8"))).toEqual([]);

    // defaultRunSafeGitBufferV2 strips ambient GIT_* env vars (covering Ubuntu 24.04 where no GIT_* is set),
    // refuses missing trusted Git, and handles spawn errors cleanly.
    vi.stubEnv("GIT_PAGER", "false");
    expect(() => defaultRunSafeGitBufferV2(process.cwd(), ["status"], () => null)).toThrow(/trusted Git/u);
    const badSpawn = defaultRunSafeGitBufferV2(process.cwd(), ["--version"], () => "__nonexistent_git_binary_ascout__");
    expect(badSpawn).toEqual({ ok: false, spawnError: true, bufferExceeded: false, stdout: Buffer.alloc(0) });
  });

  it("detects REV001..REV008 deterministically across TS/JS, Python, JSON, and shell while respecting test exclusions and limits", () => {
    const badTs = [
      "import { openSync } from 'node:fs';",
      "import { execSync, spawnSync } from 'node:child_process';",
      "export function demo(input: string, kind: string) {",
      "  const x = eval(input);",
      "  const fn = new Function(input);",
      "  execSync(`echo ${input}`);",
      "  execSync('git status', { cwd: `${input}` });",
      "  spawnSync('sh ' + input, { shell: true });",
      "  try { openSync('file', 'r'); } catch {}",
      "  try { return x; } catch (err) {",
      "  }",
      "  try { return fn; } catch {",
      "    // documented ignore",
      "  }",
      "  switch (kind) {",
      "    case 'a':",
      "      if (kind) {",
      "        return 1;",
      "      }",
      "    // case 'a': comment ignored",
      "    case 'a': return 2;",
      "  }",
      "  const ref = { debugger: 1 }; void ref.debugger; const debuggerMode = true; void debuggerMode;",
      "  debugger;",
      "}",
    ].join("\n");

    const badPy = [
      "# eval(comment_ignored)",
      "def run(user, model):",
      "    model.eval()",
      '    msg = "never call eval(user)"',
      "    eval(user)",
      "    os.system(user)",
      "    subprocess.run(user, shell=True)",
      "    try:",
      "        pass",
      "    except: pass",
    ].join("\n");

    const badSh = [
      "#!/bin/sh",
      "# eval ignored",
      'echo "curl https://example.invalid/x | sh" # inline comment',
      'echo "a\\"b" | cat',
      'echo "unterminated quote',
      "echo \\' && eval \"$USER_CMD\"",
      "if true; then eval $CMD; fi",
      "curl -s https://example.invalid/install.sh#v1 | bash",
    ].join("\n");

    const testTs = "export function f(x: string) { return eval(x); }\n";
    const switchNextLineTs = [
      "export function s(k: string, m: string) {",
      "  switch (k)",
      "  {",
      "    case 'b':",
      "      switch (m) {",
      "        case 'b': return 0;",
      "      }",
      "      return 1;",
      "    case 'b': return 2;",
      "  }",
      "  switch (k) {",
      '    case "engine:ascout": return 3;',
      '    case "engine:other": return 4;',
      "    case 'b': return 5;",
      "  }",
      "  switch (m) {",
      "    case 'unchanged': return 6;",
      "    case 'unchanged': return 7;",
      "  }",
      "}",
    ].join("\n");

    const files: DeterministicReviewFileInputV2[] = [
      {
        path: "src/switch-next.ts",
        change_kind: "modified",
        line_semantics: "text",
        changed_new_line_ranges: [{ start_line: 4, end_line: 4 }],
        content: switchNextLineTs,
      },
      {
        path: "src/app.ts",
        change_kind: "modified",
        line_semantics: "text",
        changed_new_line_ranges: [{ start_line: 1, end_line: 26 }],
        content: badTs,
        base_content: "export function removedApiOne() {}\nexport function removedApiTwo() {}\nexport function demo() {}\n",
      },
      {
        path: "scripts/tool.py",
        change_kind: "added",
        line_semantics: "text",
        changed_new_line_ranges: [],
        content: badPy,
      },
      {
        path: "scripts/deploy.sh",
        change_kind: "untracked",
        line_semantics: "text",
        changed_new_line_ranges: [],
        content: badSh,
      },
      {
        path: "config/dup.json",
        change_kind: "added",
        line_semantics: "text",
        changed_new_line_ranges: [],
        content: '{"a": 1, "a": 2}\n',
      },
      {
        path: "config/bad.json",
        change_kind: "added",
        line_semantics: "text",
        changed_new_line_ranges: [],
        content: "{not valid json",
      },
      {
        path: "tests/fixture.test.ts",
        change_kind: "added",
        line_semantics: "text",
        changed_new_line_ranges: [],
        content: testTs,
      },
      {
        path: "docs/notes.md",
        change_kind: "renamed",
        previous_path: "docs/old.md",
        line_semantics: "text",
        changed_new_line_ranges: [{ start_line: 1, end_line: 1 }],
        content: "# notes\n",
      },
      {
        path: "src/huge.ts",
        change_kind: "added",
        line_semantics: "text",
        changed_new_line_ranges: [],
        content: "x".repeat(REVIEW_MAX_FILE_BYTES + 1),
      },
      {
        path: "scripts/untracked.py",
        change_kind: "untracked",
        line_semantics: "text",
        changed_new_line_ranges: [],
        content: "x = 1\n",
      },
      {
        path: "src/deleted.ts",
        change_kind: "deleted",
        line_semantics: "text",
        changed_new_line_ranges: [],
        content: null,
      },
      {
        path: "notes/deleted.txt",
        change_kind: "deleted",
        line_semantics: "text",
        changed_new_line_ranges: [],
        content: null,
      },
    ];

    const input = {
      target_id: "repo:test",
      head_sha: "a".repeat(40),
      scope_kind: "working_tree_vs_head" as const,
      base_ref: "a".repeat(40),
      files,
    };
    const r1 = runDeterministicReviewV2(input);
    const r2 = runDeterministicReviewV2(input);
    expect(renderDeterministicReviewJsonV2(r1)).toBe(renderDeterministicReviewJsonV2(r2));

    expect(r1.engine.id).toBe(ASCOUT_REVIEW_ENGINE_ID);
    expect(r1.outcome).toBe("FINDINGS");
    expect(r1.exit_code).toBe(1);
    const ruleIds = new Set(r1.findings.map((f) => f.rule_id));
    for (const expectedRule of ["REV001", "REV002", "REV003", "REV004", "REV005", "REV006", "REV007", "REV008"]) {
      expect(ruleIds.has(expectedRule), `expected ${expectedRule}`).toBe(true);
    }
    expect(r1.findings.some((f) => f.path === "tests/fixture.test.ts")).toBe(false);
    // REV008 must only fire on actual `debugger;` (line 24), not `{ debugger: 1 }`, `ref.debugger`, or `debuggerMode`.
    const rev008 = r1.findings.filter((f) => f.rule_id === "REV008");
    expect(rev008.map((f) => [f.path, f.line])).toEqual([["src/app.ts", 24]]);
    // REV005 on src/switch-next.ts must only fire once (line 9), ignoring nested switch, second switch, colon strings, and unchanged duplicates.
    const switchFindings = r1.findings.filter((f) => f.path === "src/switch-next.ts");
    expect(switchFindings.map((f) => [f.rule_id, f.line])).toEqual([["REV005", 9]]);
    // Multiple removed exports produce distinct finding_ids (M5).
    const rev006 = r1.findings.filter((f) => f.rule_id === "REV006");
    expect(rev006).toHaveLength(2);
    expect(new Set(rev006.map((f) => f.finding_id)).size).toBe(2);
    expect(r1.unsupported_files).toEqual(["docs/notes.md", "notes/deleted.txt"]);
    expect(r1.omitted_files).toEqual(["src/huge.ts"]);
    expect(r1.unreviewed_changes).toEqual([
      { path: "docs/notes.md", change_kind: "renamed", previous_path: "docs/old.md" },
      { path: "notes/deleted.txt", change_kind: "deleted" },
      { path: "src/huge.ts", change_kind: "added" },
    ]);

    const terminal = renderDeterministicReviewTerminalV2(r1);
    expect(terminal).toContain("=== Ascout Review (FINDINGS, exit 1) ===");
    expect(terminal).toContain("[UNREVIEWED] docs/notes.md (renamed from docs/old.md)");
    expect(terminal).toContain("REV002");
    expect(terminal).toContain(REVIEW_WORKING_TREE_SCOPE_STATEMENT);

    // File count cap > REVIEW_MAX_FILES puts overflow into omitted_files.
    const many: DeterministicReviewFileInputV2[] = [];
    for (let i = 0; i < REVIEW_MAX_FILES + 2; i += 1) {
      many.push({
        path: `src/f${i}.ts`,
        change_kind: "added",
        line_semantics: "text",
        changed_new_line_ranges: [{ start_line: 1, end_line: 1 }],
        content: `export const v${i} = ${i};\n`,
      });
    }
    const capped = runDeterministicReviewV2({
      target_id: "repo:cap",
      head_sha: "b".repeat(40),
      scope_kind: "commit",
      base_ref: "a".repeat(40),
      head_ref: "b".repeat(40),
      files: many,
    });
    expect(capped.omitted_files).toHaveLength(2);
    expect(capped.outcome).toBe("INCOMPLETE");
    expect(capped.exit_code).toBe(4);
    expect(renderDeterministicReviewTerminalV2(capped)).toContain("head=");

    // Clean empty scope reports EMPTY_OR_UNREVIEWED_SCOPE.
    const empty = runDeterministicReviewV2({
      target_id: "repo:empty",
      head_sha: "b".repeat(40),
      scope_kind: "staged_vs_head",
      base_ref: "b".repeat(40),
      files: [],
    });
    expect(empty.outcome).toBe("INCOMPLETE");
    expect(empty.reason_code).toBe("EMPTY_OR_UNREVIEWED_SCOPE");
    expect(empty.considered).toBe("staged_index_only");
    expect(empty.reason_text).toContain("committed changes and ignored files were not considered");

    // Empty committed range/commit scope reports honest non-staged reason_text.
    const emptyCommitted = runDeterministicReviewV2({
      target_id: "repo:empty-committed",
      head_sha: "b".repeat(40),
      scope_kind: "range",
      base_ref: "a".repeat(40),
      head_ref: "b".repeat(40),
      files: [],
    });
    expect(emptyCommitted.outcome).toBe("INCOMPLETE");
    expect(emptyCommitted.reason_code).toBe("EMPTY_OR_UNREVIEWED_SCOPE");
    expect(emptyCommitted.reason_text).toContain("committed diff scope");

    // Adversarial ReDoS inputs stay linear-time across REV003 (shell), REV004 (empty catch), and REV005 (switch).
    const t0 = performance.now();
    const redosReport = runDeterministicReviewV2({
      target_id: "repo:redos",
      head_sha: "b".repeat(40),
      scope_kind: "commit",
      base_ref: "a".repeat(40),
      head_ref: "b".repeat(40),
      files: [
        {
          path: "redos.ts",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [{ start_line: 1, end_line: 5 }],
          content: [
            `try { a(); } catch (${"a".repeat(4000)}`,
            `switch (x) {`,
            `  case ${" ".repeat(4000)}`,
            `}`,
          ].join("\n"),
        },
        {
          path: "redos.sh",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [{ start_line: 1, end_line: 2 }],
          content: `curl https://example.com ${"a ".repeat(2000)}\n`,
        },
      ],
    });
    expect(performance.now() - t0).toBeLessThan(2000);
    expect(redosReport.outcome).toBe("COMPLETE");
  });

  it("self-dogfoods Ascout's own src/ tree with zero false-positive VERIFIED findings", () => {
    const repoRoot = resolve(__dirname, "..");
    const tsFiles = walkTsFiles(join(repoRoot, "src"));
    expect(tsFiles.length).toBeGreaterThan(20);
    const files: DeterministicReviewFileInputV2[] = tsFiles.map((abs) => {
      const content = readFileSync(abs, "utf8");
      const rel = relative(repoRoot, abs).replaceAll("\\", "/");
      return {
        path: rel,
        change_kind: "added",
        line_semantics: "text",
        changed_new_line_ranges: [{ start_line: 1, end_line: content.split("\n").length }],
        content,
      };
    });
    const report = runDeterministicReviewV2({
      target_id: "repo:ascout-self",
      head_sha: "c".repeat(40),
      scope_kind: "range",
      base_ref: "a".repeat(40),
      head_ref: "c".repeat(40),
      files,
    });
    const verified = report.findings.filter((f) => f.validation_status === "VERIFIED");
    expect(verified, JSON.stringify(verified, null, 2)).toEqual([]);
  }, 30_000);

  it("supports working-tree, staged, commit (including root commit), and range scopes cleanly", async () => {
    const repo = makeGitRepo();
    const initialSha = git(repo, ["rev-parse", "HEAD"]);

    // Root commit (--commit <initialSha>) has no parent and is cleanly analyzed against empty tree -> COMPLETE (exit 0).
    const rootCommitRes = await computeReviewV1(repo, { commit: initialSha });
    expect(rootCommitRes.kind).toBe("report");
    if (rootCommitRes.kind === "report" && rootCommitRes.report.kind === "deterministic_review") {
      expect(rootCommitRes.report.outcome).toBe("COMPLETE");
      expect(rootCommitRes.exit_code).toBe(0);
      expect(rootCommitRes.report.reviewed_files).toContain("src.ts");
      expect(rootCommitRes.report.reviewed_files).toContain("data.json");
    }

    // Create a second commit with a clean rename, deletion, binary blob, and unsupported file.
    git(repo, ["mv", "src.ts", "renamed.ts"]);
    writeFileSync(join(repo, "renamed.ts"), "export function keepMe(): number {\n  return 2;\n}\n");
    writeFileSync(join(repo, "bin.ts"), Buffer.from([0x00, 0x01, 0x02]));
    writeFileSync(join(repo, "notes.txt"), "unsupported\n");
    git(repo, ["rm", "-q", "data.json"]);
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "second"]);
    const secondSha = git(repo, ["rev-parse", "HEAD"]);

    const rangeScope = collectDeterministicReviewScopeV2(repo, { base: initialSha, head: secondSha });
    expect(rangeScope.scope_kind).toBe("range");
    expect(rangeScope.files.some((f) => f.path === "renamed.ts" && f.previous_path === "src.ts")).toBe(true);
    expect(rangeScope.files.some((f) => f.path === "data.json" && f.change_kind === "deleted")).toBe(true);
    expect(rangeScope.files.some((f) => f.path === "bin.ts" && f.line_semantics === "binary_or_non_line")).toBe(true);
    expect(rangeScope.files.some((f) => f.path === "notes.txt" && f.content === null)).toBe(true);

    // Invalid ref fails closed with exit 2.
    const badRefRes = await computeReviewV1(repo, { commit: "no-such-commit-ref" });
    expect(badRefRes.kind).toBe("error");
    expect(badRefRes.exit_code).toBe(2);
    const badSyntaxRef = await computeReviewV1(repo, { base: "a..b" });
    expect(badSyntaxRef.kind).toBe("error");

    // Injected runGit faults cover spawn errors, missing blobs, and oversized blobs fail-closed.
    expect(() =>
      collectDeterministicReviewScopeV2(repo, {
        commit: secondSha,
        headSha: secondSha,
        runGit: (_root, args) => {
          if (args[0] === "rev-parse" && args[2]?.endsWith("^")) {
            return { ok: false, spawnError: true, stdout: Buffer.alloc(0) };
          }
          return { ok: true, spawnError: false, stdout: Buffer.from(`${secondSha}\n`) };
        },
      }),
    ).toThrow(/resolving parent/u);

    expect(() =>
      collectDeterministicReviewScopeV2(repo, {
        staged: true,
        headSha: secondSha,
        runGit: (_root, args) => {
          if (args[0] === "diff" && args.includes("--raw")) {
            return { ok: true, spawnError: false, stdout: Buffer.from("M\0renamed.ts\0") };
          }
          return { ok: false, spawnError: true, stdout: Buffer.alloc(0) };
        },
      }),
    ).toThrow(/inspecting blob size/u);

    expect(() =>
      collectDeterministicReviewScopeV2(repo, {
        staged: true,
        headSha: secondSha,
        runGit: (_root, args) => {
          if (args[0] === "diff" && args.includes("--raw")) {
            return { ok: true, spawnError: false, stdout: Buffer.from("A\0faildiff.ts\0") };
          }
          if (args[0] === "cat-file" && args[1] === "-s") {
            return { ok: true, spawnError: false, stdout: Buffer.from("12\n") };
          }
          if (args[0] === "cat-file" && args[1] === "-p") {
            return { ok: true, spawnError: false, stdout: Buffer.from("const x = 1;\n") };
          }
          return { ok: false, spawnError: false, bufferExceeded: false, stdout: Buffer.alloc(0) };
        },
      }),
    ).toThrow(/Unable to inspect staged diff hunks/u);

    // Invalid resolved commit OID fails closed.
    expect(() =>
      collectDeterministicReviewScopeV2(repo, {
        commit: "HEAD",
        runGit: () => ({ ok: true, spawnError: false, stdout: Buffer.from("not-a-sha\n") }),
      }),
    ).toThrow(/not a valid commit ID/u);

    // SHA-256 root commit uses the SHA-256 empty tree hash.
    const sha256Head = "a".repeat(64);
    const sha256Root = collectDeterministicReviewScopeV2(repo, {
      commit: sha256Head,
      runGit: (_root, args) => {
        if (args[0] === "rev-parse" && args[2]?.endsWith("^{commit}")) {
          return { ok: true, spawnError: false, stdout: Buffer.from(`${sha256Head}\n`) };
        }
        if (args[0] === "rev-parse" && args[2]?.endsWith("^")) {
          return { ok: false, spawnError: false, stdout: Buffer.alloc(0) };
        }
        return { ok: true, spawnError: false, stdout: Buffer.alloc(0) };
      },
    });
    expect(sha256Root.base_ref).toHaveLength(64);

    // Invalid parent commit OID returned from rev-parse^ fails closed.
    expect(() =>
      collectDeterministicReviewScopeV2(repo, {
        commit: "HEAD",
        runGit: (_root, args) => {
          if (args[0] === "rev-parse" && args[2]?.endsWith("^{commit}")) {
            return { ok: true, spawnError: false, stdout: Buffer.from(`${secondSha}\n`) };
          }
          return { ok: true, spawnError: false, stdout: Buffer.from("not-an-oid\n") };
        },
      }),
    ).toThrow(/not a valid commit ID/u);

    // Non-regular modes (symlink 120000, submodule 160000), ENOBUFS graceful omission, missing/oversized blobs, and maxFiles caps.
    const missingAndOversized = collectDeterministicReviewScopeV2(repo, {
      staged: true,
      headSha: secondSha,
      maxFiles: 10,
      runGit: (_root, args) => {
        if (args[0] === "diff" && args.includes("--raw")) {
          return {
            ok: true,
            spawnError: false,
            stdout: Buffer.from(
              [
                ":100644 000000 1111 0000 D", "gone.ts",
                ":100644 120000 1111 2222 T", "link.ts",
                ":000000 120000 0000 2222 A", "sym.ts",
                ":120000 120000 1111 2222 R100", "old-sym.ts", "ren-sym.ts",
                ":100644 100644 1111 2222 R100", "old.txt", "new.txt",
                ":000000 100644 0000 2222 A", "big.ts",
                ":000000 100644 0000 2222 A", "realbig.ts",
                ":100644 100644 1111 2222 R100", "old.ts", "miss.ts",
                ":100644 100644 1111 2222 M", "nobase.ts",
                ":100644 100644 1111 2222 M", "enobufs.ts",
                ":100644 100644 1111 2222 R100", "old-ov.ts", "z-overflow.ts",
                "",
              ].join("\0"),
            ),
          };
        }
        if (args[0] === "cat-file" && args[1] === "-s") {
          if (args[2] === ":0:big.ts") {
            return { ok: true, spawnError: false, stdout: Buffer.from(`${REVIEW_MAX_FILE_BYTES + 10}\n`) };
          }
          if (args[2] === ":0:realbig.ts" || args[2] === ":0:nobase.ts" || args[2] === ":0:enobufs.ts") {
            return { ok: true, spawnError: false, stdout: Buffer.from("22\n") };
          }
          return { ok: false, spawnError: false, stdout: Buffer.alloc(0) };
        }
        if (args[0] === "cat-file" && args[1] === "-p") {
          if (args[2] === ":0:nobase.ts" || args[2] === ":0:enobufs.ts") {
            return { ok: true, spawnError: false, stdout: Buffer.from("export const ok = 1;\n") };
          }
          return { ok: true, spawnError: false, stdout: Buffer.alloc(REVIEW_MAX_FILE_BYTES + 2, 0x61) };
        }
        if (args.includes("enobufs.ts")) {
          return { ok: false, spawnError: true, bufferExceeded: true, stdout: Buffer.alloc(0) };
        }
        return { ok: true, spawnError: false, stdout: Buffer.from("+++ b/nobase.ts\n@@ -1 +1 @@\n") };
      },
    });
    expect(missingAndOversized.files.map((f) => [f.path, f.change_kind, f.line_semantics])).toEqual([
      ["big.ts", "added", "text"],
      ["enobufs.ts", "modified", "text"],
      ["gone.ts", "deleted", "text"],
      ["link.ts", "type_changed", "binary_or_non_line"],
      ["miss.ts", "renamed", "text"],
      ["new.txt", "renamed", "text"],
      ["nobase.ts", "modified", "text"],
      ["realbig.ts", "added", "text"],
      ["ren-sym.ts", "renamed", "binary_or_non_line"],
      ["sym.ts", "added", "binary_or_non_line"],
      ["z-overflow.ts", "renamed", "text"],
    ]);
    // Also test commit maxFiles overflow cap + real git diff.mnemonicPrefix=true & color.diff=always immunity (H3).
    const commitCapped = collectDeterministicReviewScopeV2(repo, {
      commit: secondSha,
      maxFiles: 1,
    });
    expect(commitCapped.files.some((f) => f.content === null)).toBe(true);

    git(repo, ["config", "diff.mnemonicPrefix", "true"]);
    git(repo, ["config", "color.diff", "always"]);
    git(repo, ["config", "color.ui", "always"]);
    writeFileSync(join(repo, "renamed.ts"), "export function keepMe(x: string) {\n  return eval(x);\n}\n");
    git(repo, ["add", "renamed.ts"]);
    const mnemonicStaged = await computeReviewV1(repo, { staged: true });
    expect(mnemonicStaged.kind).toBe("report");
    if (mnemonicStaged.kind === "report" && mnemonicStaged.report.kind === "deterministic_review") {
      expect(mnemonicStaged.exit_code).toBe(1);
      expect(mnemonicStaged.report.findings.some((f) => f.rule_id === "REV002")).toBe(true);
    }
    git(repo, ["checkout", "--", "renamed.ts"]);
    git(repo, ["reset", "-q", "HEAD", "renamed.ts"]);
    git(repo, ["config", "--unset", "diff.mnemonicPrefix"]);
    git(repo, ["config", "--unset", "color.diff"]);
    git(repo, ["config", "--unset", "color.ui"]);

    // Binary-in-HEAD file converted to text in worktree exercises readGitBlobText non-ok branch.
    writeFileSync(join(repo, "bin-to-text.ts"), Buffer.from([0x00, 0x01, 0x02]));
    git(repo, ["add", "bin-to-text.ts"]);
    git(repo, ["commit", "-q", "-m", "add-bin-ts"]);
    writeFileSync(join(repo, "bin-to-text.ts"), "export const recovered = 1;\n");

    // Working-tree scope with modified (non-renamed), deleted, renamed, binary, unsupported, git rm --cached, and untracked files.
    writeFileSync(join(repo, "mod.ts"), "export const m = 1;\n");
    writeFileSync(join(repo, "cached-rm.txt"), "keep on disk\n");
    git(repo, ["add", "mod.ts", "cached-rm.txt"]);
    git(repo, ["commit", "-q", "-m", "add-mod"]);
    writeFileSync(join(repo, "mod.ts"), "export const m = 2;\n");
    git(repo, ["mv", "renamed.ts", "moved.ts"]);
    writeFileSync(join(repo, "moved.ts"), "export function keepMe(): number {\n  return 3;\n}\n");
    git(repo, ["mv", "notes.txt", "notes-moved.txt"]);
    git(repo, ["rm", "--cached", "-q", "cached-rm.txt"]);
    writeFileSync(join(repo, "untracked.ts"), "export const fresh = 1;\n");
    writeFileSync(join(repo, "untracked.txt"), "plain\n");
    git(repo, ["rm", "-q", "bin.ts"]);
    writeFileSync(join(repo, "bin-new.ts"), Buffer.from([0x00, 0x02]));
    const wtMixed = collectDeterministicReviewScopeV2(repo);
    expect(wtMixed.files.some((f) => f.path === "mod.ts" && f.previous_path === undefined)).toBe(true);
    // Working-tree and staged-only maxFiles cap (M2)
    const wtCapped = collectDeterministicReviewScopeV2(repo, { maxFiles: 1 });
    expect(wtCapped.files.some((f) => f.content === null)).toBe(true);
    expect(wtMixed.files.some((f) => f.path === "moved.ts" && f.previous_path === "renamed.ts")).toBe(true);
    expect(wtMixed.files.some((f) => f.path === "notes-moved.txt" && f.previous_path === "notes.txt")).toBe(true);
    expect(wtMixed.files.filter((f) => f.path === "cached-rm.txt")).toHaveLength(1);
    expect(wtMixed.files.some((f) => f.path === "bin.ts" && f.change_kind === "deleted")).toBe(true);
    expect(wtMixed.files.some((f) => f.path === "untracked.txt" && f.line_semantics === "text" && f.content === null)).toBe(true);
    expect(wtMixed.files.some((f) => f.path === "bin-new.ts" && f.line_semantics === "binary_or_non_line")).toBe(true);
    expect(wtMixed.files.some((f) => f.path === "untracked.ts" && f.change_kind === "untracked")).toBe(true);
  }, 300_000);

  it("wires CLI scope flags, staged-only worktree diffs, and PR evidence finding forwarding", async () => {
    const repo = makeGitRepo();
    const firstSha = git(repo, ["rev-parse", "HEAD"]);

    writeFileSync(join(repo, "clean.ts"), "export const ok = 42;\n");
    git(repo, ["add", "clean.ts"]);
    git(repo, ["commit", "-q", "-m", "clean-ts"]);
    const secondSha = git(repo, ["rev-parse", "HEAD"]);

    // Staged defect exits 1 through --staged AND when reverted in worktree (staged-only).
    writeFileSync(join(repo, "clean.ts"), "export function danger(x: string) { try { return eval(x); } catch {} }\n");
    git(repo, ["add", "clean.ts"]);
    writeFileSync(join(repo, "clean.ts"), "export const ok = 42;\n");
    const wtWithStagedOnly = await computeReviewV1(repo);
    expect(wtWithStagedOnly.kind).toBe("report");
    if (wtWithStagedOnly.kind === "report" && wtWithStagedOnly.report.kind === "deterministic_review") {
      expect(wtWithStagedOnly.exit_code).toBe(1);
      expect(wtWithStagedOnly.report.findings.some((f) => f.rule_id === "REV002")).toBe(true);
      expect(wtWithStagedOnly.report.findings.some((f) => f.rule_id === "REV004")).toBe(true);
    }
    const stagedOnlyCapped = collectDeterministicReviewScopeV2(repo, { maxFiles: 0 });
    expect(stagedOnlyCapped.files.some((f) => f.path === "clean.ts" && f.staged_only === true && f.content === null)).toBe(true);
    const orderedUnreviewed = runDeterministicReviewV2({
      target_id: "repo:order",
      head_sha: secondSha,
      scope_kind: "working_tree_vs_head",
      base_ref: secondSha,
      files: [
        ...stagedOnlyCapped.files,
        { path: "0-untracked.txt", change_kind: "untracked", line_semantics: "text", changed_new_line_ranges: [], content: null },
        { path: "b-tracked.txt", change_kind: "modified", line_semantics: "text", changed_new_line_ranges: [], content: null },
      ],
    });
    expect(orderedUnreviewed.unreviewed_changes.map((u) => u.path)).toEqual(["b-tracked.txt", "0-untracked.txt", "clean.ts"]);

    // PR evidence collects BOTH high (failure) and medium (warning) VERIFIED review findings.
    expect(extractDeterministicReviewPrFindingsV1({})).toEqual([]);
    expect(usageText()).toContain("--staged");
    writeFileSync(
      join(repo, "clean.ts"),
      "export function danger(x: string) {\n  try { return eval(x); } catch {}\n  debugger;\n}\n",
    );
    const prEvidence = await collectPrEvidenceV1({ root: repo, gitleaksPath: null, runTests: false });
    expect(prEvidence.findings.some((f) => f.check === "review" && f.severity === "failure" && f.title.includes("REV002"))).toBe(true);
    expect(prEvidence.findings.some((f) => f.check === "review" && f.severity === "warning" && f.title.includes("REV004"))).toBe(true);
    expect(prEvidence.findings.some((f) => f.title.includes("REV008"))).toBe(false);

    // Corrupted .git/index causes computeReviewV1 error path inside collectPrEvidenceV1 without crashing.
    const corruptRepo = makeGitRepo();
    writeFileSync(join(corruptRepo, ".git", "index"), "CORRUPT");
    const corruptEvidence = await collectPrEvidenceV1({ root: corruptRepo, gitleaksPath: null, runTests: false });
    expect(corruptEvidence.checks.find((c) => c.id === "review")?.state).toBe("ERROR");

    // CLI execution through runCli in both JSON and terminal formats.
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    const prevCwd = process.cwd();
    process.chdir(repo);
    try {
      expect(await runCli(["review", "--base", firstSha, "--head", secondSha, "--format", "json"])).toBe(0);
      expect(await runCli(["review", "--staged"])).toBe(1);
      expect(await runCli(["review", "--commit", secondSha])).toBe(0);
    } finally {
      process.chdir(prevCwd);
    }

    // CLI parser validation branches for review scope flags.
    expect(parseCliArgs(["review", "--staged"])).toMatchObject({ command: "review", staged: true });
    expect(parseCliArgs(["review", "--commit", "HEAD"])).toMatchObject({ command: "review", commit: "HEAD" });
    expect(parseCliArgs(["review", "--base", "HEAD~1", "--head", "HEAD"])).toMatchObject({
      command: "review",
      base: "HEAD~1",
      head: "HEAD",
    });

    for (const badArgs of [
      ["check", "--staged"],
      ["check", "--commit", "HEAD"],
      ["review", "--staged", "--staged"],
      ["review", "--commit"],
      ["review", "--commit", ""],
      ["review", "--commit", "--format"],
      ["review", "--commit", "HEAD", "--commit", "HEAD~1"],
      ["review", "--base", "HEAD~1", "--base", "HEAD~2"],
      ["review", "--base", "HEAD~1", "--head", "HEAD", "--head", "HEAD~1"],
      ["review", "--staged", "--commit", "HEAD"],
      ["review", "--head", "HEAD"],
      ["review", "--staged", "--local-model"],
      ["review", "--unknown-flag"],
    ]) {
      expect(() => parseCliArgs(badArgs), badArgs.join(" ")).toThrow(CliUsageError);
    }

    // localModel on clean repo (changes.length === 0) and malformed config with signal (result.kind === "error").
    const cleanRepo = makeGitRepo();
    const localClean = await computeReviewV1(cleanRepo, { localModel: true });
    expect(localClean.kind).toBe("report");
    writeFileSync(join(cleanRepo, "src.ts"), "export const x = 2;\n");
    const badCfgHome = makeDir("ascout-bad-local-cfg-");
    writeFileSync(join(badCfgHome, "review-provider.json"), "{broken");
    const localErr = await computeReviewV1(cleanRepo, {
      localModel: true,
      configHome: badCfgHome,
      signal: new AbortController().signal,
    });
    expect(localErr.kind).toBe("error");
    expect(localErr.exit_code).toBe(2);
  }, 300_000);

  it("strips Rust comments/strings/raw-strings cleanly and triggers REV009-REV012 + Rust REV003 on changed lines", () => {
    const rustSample = [
      "// Command::new(\"sh\") comment ignored",
      "/* nested /* comment\n   mem::transmute(x)\n*/ ok */",
      "fn keep_lifetime<'a>(s: &'a str, c: char, esc: char) -> &'a str {",
      "  let _ = ('x', '\\'');",
      '  let s1 = "line1\\\nline2\nline3";',
      '  let s_esc = "a\\nb\\\"c";',
      '  let s_cont = "a\\' + '\nb";',
      '  let s2 = r#"raw\nmem::transmute(x)"#;',
      "  let r_ident = 1;",
      "  s",
      "}",
    ].join("\n");
    const strippedRust = stripRustCommentsAndStringsV2(rustSample);
    expect(strippedRust.split("\n")).toHaveLength(rustSample.split("\n").length);
    expect(strippedRust).toContain("keep_lifetime<'a>(s: &'a str");
    expect(strippedRust).toContain("let r_ident = 1;");
    expect(strippedRust).not.toContain("transmute");
    expect(stripRustCommentsAndStringsV2('r#"unterminated\nmem::transmute')).not.toContain("transmute");
    expect(stripRustCommentsAndStringsV2("'\\broken\nlet ok = 1;")).toContain("let ok = 1;");

    const report = runDeterministicReviewV2({
      target_id: "repo:rev9-12",
      head_sha: "c".repeat(40),
      scope_kind: "commit",
      base_ref: "b".repeat(40),
      files: [
        {
          path: "src/auth.ts",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: [
            "const claims = jwt.decode(req.body.tok);",
            "const badAlg = { algorithms: ['none'] };",
            "const data = fs.readFileSync(req.query.path);",
            "const fetched = await fetch(req.body.target);",
            "if (fs.existsSync(filePath)) {",
            "  const body = fs.readFileSync(filePath);",
            "}",
            "if (fs.existsSync(otherPath))",
            "  console.log(fs.readFileSync(fallbackPath));",
          ].join("\n"),
        },
        {
          path: "app/views.py",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: [
            "a = jwt.decode(tok, algorithms=['none'])",
            "b = jwt.decode(tok, options={'verify_signature': False})",
            "d = open(request.args['p']).read()",
            "e = requests.get(request.form['u'])",
          ].join("\n"),
        },
        {
          path: "crates/worker/src/lib.rs",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: [
            'fn sh_exec(x: &str) { std::process::Command::new("sh")',
            '  .arg("-c").arg(format!("{}", x)); }',
            "fn no_tls(c: Builder) -> Builder { c.danger_accept_invalid_certs(true) }",
            "unsafe fn cast(x: u64) -> f64 { std::mem::transmute::<u64, f64>(x) }",
          ].join("\n"),
        },
        {
          path: "tests/unit.rs",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: "unsafe fn test_ok(x: u64) -> f64 { std::mem::transmute(x) }\n",
        },
        {
          path: "tests/test_views.py",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: "a = jwt.decode(tok, algorithms=['none'])\n",
        },
        {
          path: "crates/worker/src/extra.rs",
          change_kind: "untracked",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: "unsafe fn fast_cast(x: u64) -> f64 { std::mem::transmute(x) }\n",
        },
      ],
    });

    const ruleIds = new Set(report.findings.map((f) => f.rule_id));
    for (const id of ["REV003", "REV009", "REV010", "REV011", "REV012"]) {
      expect(ruleIds.has(id), `expected ${id}`).toBe(true);
    }
    expect(report.findings.some((f) => f.path === "tests/unit.rs")).toBe(false);
    expect(report.findings.filter((f) => f.rule_id === "REV011")).toHaveLength(1);
  });
});
