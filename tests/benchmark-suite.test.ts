import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assembleBenchmarkReportV1,
  computeBenchmarkTrackMetricsV1,
  renderBenchmarkMarkdownV1,
  renderBenchmarkTerminalV1,
  runBenchmarkSuiteV1,
} from "../src/benchmark/suite.js";
import {
  BenchmarkCliUsageError,
  parseBenchmarkCliArgsV1,
  runBenchmarkCommandV1,
} from "../src/benchmark/cli-command.js";
import { composeSourceState } from "../src/check.js";
import { runCli } from "../src/cli.js";
import { listEvidenceManifestsV1, verifyEvidenceV1 } from "../src/evidence/manifest.js";

const tempDirs: string[] = [];

function makeGitRepo(prefix = "ascout-bench-repo-"): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  const git = (args: readonly string[]) =>
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.name", "Ascout Test"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, "README.md"), "# Bench Repo\n", "utf8");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe("ascout benchmark CLI parser and metric aggregation", () => {
  it("parses valid benchmark flags and rejects duplicates or invalid values", () => {
    expect(parseBenchmarkCliArgsV1([])).toEqual({ record: false, format: "terminal" });
    expect(
      parseBenchmarkCliArgsV1(["--out", "benchmarks/results/latest.json", "--record", "--format", "json"]),
    ).toEqual({
      outPath: "benchmarks/results/latest.json",
      record: true,
      format: "json",
    });
    expect(parseBenchmarkCliArgsV1(["--format", "markdown"])).toEqual({
      record: false,
      format: "markdown",
    });
    expect(parseBenchmarkCliArgsV1(["--format", "terminal"])).toEqual({
      record: false,
      format: "terminal",
    });

    for (const bad of [
      ["--out"],
      ["--out", "   "],
      ["--out", "--record"],
      ["--out", "a.json", "--out", "b.json"],
      ["--record", "--record"],
      ["--format"],
      ["--format", "yaml"],
      ["--format", "json", "--format", "terminal"],
      ["--unknown"],
    ]) {
      expect(() => parseBenchmarkCliArgsV1(bad)).toThrow(BenchmarkCliUsageError);
    }
    for (const ansiBad of [["--unknown\x1b[31m"], ["--format", "yaml\x1b[31m"]]) {
      let msg = "";
      try {
        parseBenchmarkCliArgsV1(ansiBad);
      } catch (err) {
        expect(err).toBeInstanceOf(BenchmarkCliUsageError);
        msg = (err as Error).message;
      }
      expect(msg).not.toContain("\x1b");
      expect(msg.length).toBeGreaterThan(0);
    }
  });

  it("computes precision, recall, fpr, fnr, holdouts, FINDINGS, and SOURCE_DRIFT deterministically", () => {
    const emptyPos = computeBenchmarkTrackMetricsV1(
      "review",
      [{ expectedPositive: false, actualPositive: false }],
      12,
    );
    expect(emptyPos).toMatchObject({
      precision: 1,
      recall: 1,
      fpr: 0,
      fnr: 0,
      fp: 0,
      fn: 0,
      holdout_total: 0,
      holdout_passed: 0,
      status: "PASS",
    });

    const fnOnly = computeBenchmarkTrackMetricsV1(
      "review",
      [{ expectedPositive: true, actualPositive: false, holdout: true }],
      4,
    );
    expect(fnOnly).toMatchObject({
      fp: 0,
      fn: 1,
      precision: 1,
      recall: 0,
      fpr: 0,
      fnr: 1,
      holdout_total: 1,
      holdout_passed: 0,
      status: "FAIL",
    });

    const failing = computeBenchmarkTrackMetricsV1(
      "security",
      [
        { expectedPositive: true, actualPositive: true, holdout: true },
        { expectedPositive: false, actualPositive: true },
        { expectedPositive: true, actualPositive: false },
      ],
      8,
    );
    expect(failing).toMatchObject({
      tp: 1,
      fp: 1,
      fn: 1,
      tn: 0,
      precision: 0.5,
      recall: 0.5,
      fpr: 1,
      fnr: 0.5,
      holdout_total: 1,
      holdout_passed: 1,
      status: "FAIL",
    });

    const driftedReport = assembleBenchmarkReportV1([emptyPos], "h:d", true, 5);
    expect(driftedReport).toMatchObject({ outcome: "SOURCE_DRIFT", exit_code: 3, source_drifted: true });
    expect(driftedReport.resource_usage.platform).toBe(process.platform);

    const regressionReport = assembleBenchmarkReportV1([emptyPos, failing], "h:d", false, 20);
    expect(regressionReport).toMatchObject({
      outcome: "FINDINGS",
      exit_code: 1,
      reason_code: "BENCHMARK_REGRESSION_DETECTED",
    });
  });
});

describe("ascout benchmark 5-track suite and CLI integration", () => {
  it("runs all 5 offline tracks (>=45 cases + holdouts) with precision=1, recall=1, supports --record, and detects source drift", async () => {
    const repo = makeGitRepo();
    const report = await runBenchmarkSuiteV1(repo, { record: true });

    expect(report.outcome).toBe("COMPLETE");
    expect(report.exit_code).toBe(0);
    expect(report.evidence_id).toBeTruthy();
    expect(report.resource_usage.peak_rss_mb).toBeGreaterThan(0);
    expect(report.resource_usage.node_version).toBe(process.version);
    expect(report.tracks).toHaveLength(5);
    let totalCases = 0;
    let totalHoldouts = 0;
    for (const track of report.tracks) {
      expect(track.status).toBe("PASS");
      expect(track.precision).toBe(1);
      expect(track.recall).toBe(1);
      expect(track.fpr).toBe(0);
      expect(track.fnr).toBe(0);
      expect(track.holdout_total).toBeGreaterThan(0);
      expect(track.holdout_passed).toBe(track.holdout_total);
      totalCases += track.cases_total;
      totalHoldouts += track.holdout_total;
    }
    expect(totalCases).toBeGreaterThanOrEqual(45);
    expect(totalHoldouts).toBeGreaterThanOrEqual(12);

    const listed = listEvidenceManifestsV1(repo);
    expect(listed.manifests).toHaveLength(1);
    expect(listed.manifests[0]!.kind).toBe("benchmark");
    expect(verifyEvidenceV1(repo, "all").status).toBe("CONTENT_INTEGRITY_VERIFIED");

    const term = renderBenchmarkTerminalV1(report);
    expect(term).toContain("COMPLETE");
    expect(term).toContain(`evidence recorded: ${report.evidence_id}`);
    const md = renderBenchmarkMarkdownV1(report);
    expect(md).toContain("# Ascout Benchmark Results");
    expect(md).toContain(`**Evidence ID:** \`${report.evidence_id}\``);

    // Unrecorded run omits evidence ID lines cleanly
    const plainReport = assembleBenchmarkReportV1(report.tracks, report.source_identity, false, 15);
    expect(renderBenchmarkTerminalV1(plainReport)).not.toContain("evidence recorded:");
    expect(renderBenchmarkMarkdownV1(plainReport)).not.toContain("Evidence ID:");

    // Simulated drift -> exit 3, cleared tracks, zero extra CAS manifest recorded
    let calls = 0;
    const baseState = composeSourceState(repo);
    const stubTracks = async () => report.tracks;
    const driftedHead = await runBenchmarkSuiteV1(repo, {
      record: true,
      runTracks: stubTracks,
      readSourceState: () => {
        calls += 1;
        return calls === 1 ? baseState : { ...baseState, head_sha: "b".repeat(40) };
      },
    });
    expect(driftedHead.outcome).toBe("SOURCE_DRIFT");
    expect(driftedHead.exit_code).toBe(3);
    expect(driftedHead.tracks).toEqual([]);
    expect(driftedHead.evidence_id).toBeUndefined();
    expect(listEvidenceManifestsV1(repo).manifests).toHaveLength(1);

    let digestCalls = 0;
    const driftedDigest = await runBenchmarkSuiteV1(repo, {
      record: false,
      runTracks: stubTracks,
      readSourceState: () => {
        digestCalls += 1;
        return digestCalls === 1 ? baseState : { ...baseState, tree_digest: "tree:" + "c".repeat(40) };
      },
    });
    expect(driftedDigest.outcome).toBe("SOURCE_DRIFT");
    expect(driftedDigest.exit_code).toBe(3);
    expect(driftedDigest.tracks).toEqual([]);

    let repoIdCalls = 0;
    const driftedRepoId = await runBenchmarkSuiteV1(repo, {
      record: false,
      runTracks: stubTracks,
      readSourceState: () => {
        repoIdCalls += 1;
        return repoIdCalls === 1 ? baseState : { ...baseState, repository_id: "git-tree:different" };
      },
    });
    expect(driftedRepoId.outcome).toBe("SOURCE_DRIFT");
    expect(driftedRepoId.exit_code).toBe(3);
    expect(driftedRepoId.tracks).toEqual([]);

    const escapedMd = renderBenchmarkMarkdownV1({
      ...report,
      source_identity: "head\x1b[31m:tree\x07",
      reason_code: "REASON\x1b[33m_ESC",
    });
    expect(escapedMd).not.toContain("\x1b");
    expect(escapedMd).not.toContain("\x07");

    // Inherited GIT_* environment pollution must not break fixture creation
    const prevGitDir = process.env.GIT_DIR;
    process.env.GIT_DIR = join(repo, "nonexistent-bogus-git");
    try {
      const envIsolated = await runBenchmarkSuiteV1(repo, {
        record: false,
        readSourceState: () => baseState,
      });
      expect(envIsolated.outcome).toBe("COMPLETE");
      expect(envIsolated.tracks).toHaveLength(5);
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }
  }, 240_000);

  it("writes contained --out JSON/Markdown files, rejects escapes/subdirectories/.ascout/.git, and dispatches through CLI", async () => {
    const repo = makeGitRepo("ascout-bench-cli-");
    const outsideDir = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-bench-outside-")));
    tempDirs.push(outsideDir);

    mkdirSync(join(repo, ".ascout"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), "linked-out\njunc-ascout\n", "utf8");
    symlinkSync(outsideDir, join(repo, "linked-out"), process.platform === "win32" ? "junction" : "dir");
    symlinkSync(join(repo, ".ascout"), join(repo, "junc-ascout"), process.platform === "win32" ? "junction" : "dir");
    mkdirSync(join(repo, "existing-dir"), { recursive: true });
    writeFileSync(join(repo, "existing-top.json"), "{}\n", "utf8");

    const stdout: string[] = [];
    const stderr: string[] = [];
    const streams = {
      writeStdout: (t: string) => stdout.push(t),
      writeStderr: (t: string) => stderr.push(t),
    };
    const fastSuiteOpts = {
      runTracks: async () => [
        computeBenchmarkTrackMetricsV1("review", [{ expectedPositive: true, actualPositive: true }], 1),
      ],
    };

    // Contained nested non-existent directory & missing top-level file -> succeed cleanly
    expect(
      await runBenchmarkCommandV1(repo, { outPath: "nested/results/latest.json", record: false, format: "json" }, streams, fastSuiteOpts),
    ).toBe(0);
    expect(JSON.parse(readFileSync(join(repo, "nested", "results", "latest.json"), "utf8")).outcome).toBe("COMPLETE");
    expect(JSON.parse(stdout.join("")).kind).toBe("benchmark");

    stdout.length = 0;
    expect(await runBenchmarkCommandV1(repo, { outPath: "top-level.json", record: false, format: "json" }, streams, fastSuiteOpts)).toBe(0);

    // Existing file overwrite & existing parent dir + markdown + terminal formats
    stdout.length = 0;
    expect(await runBenchmarkCommandV1(repo, { outPath: "existing-top.json", record: false, format: "json" }, streams, fastSuiteOpts)).toBe(0);
    stdout.length = 0;
    expect(
      await runBenchmarkCommandV1(
        repo,
        { outPath: "existing-dir/latest.md", record: false, format: "markdown" },
        streams,
        fastSuiteOpts,
      ),
    ).toBe(0);
    expect(readFileSync(join(repo, "existing-dir", "latest.md"), "utf8")).toContain("# Ascout Benchmark Results");
    expect(stdout.join("")).toContain("| Track | Status |");

    stderr.length = 0;
    expect(
      await runBenchmarkCommandV1(repo, { record: false, format: "terminal" }, streams, fastSuiteOpts),
    ).toBe(0);
    expect(stderr.join("")).toContain("=== Ascout Benchmark");

    // Path safety rejections -> exit 2 with redacted error
    writeFileSync(join(repo, ".gitignore"), "linked-out\njunc-ascout\nroot-alias\ntoctou-dir\n", "utf8");
    symlinkSync(repo, join(repo, "root-alias"), process.platform === "win32" ? "junction" : "dir");
    for (const badOut of [
      "",
      "bad\0.json",
      join(outsideDir, "abs.json"),
      "C:out.json",
      "./Z:out.json",
      ".",
      "..",
      "../escape.json",
      ".ascout",
      ".git",
      ".ASCOUT/bad.json",
      ".ascout./bad.json",
      ".git /bad.json",
      ".git/bad.json",
      "README.md/sub.json",
      "existing-dir",
      "linked-out/escape.json",
      "junc-ascout/bad.json",
      "root-alias/fresh-dir/evil.json",
    ]) {
      stderr.length = 0;
      const badExit = await runBenchmarkCommandV1(
        repo,
        { outPath: badOut, record: false, format: "json" },
        streams,
      );
      expect(badExit, `out=${badOut}`).toBe(2);
      expect(stderr.join("")).toContain("ascout benchmark:");
      expect(stderr.join("")).not.toContain(repo);
    }

    // Secret env values and ANSI escapes are redacted from CLI error output
    const prevGhToken = process.env.GH_TOKEN;
    const synthGhSecret = ["ghp", "_BenchmarkSecretToken0123456789abcd"].join("");
    process.env.GH_TOKEN = synthGhSecret;
    try {
      stderr.length = 0;
      const secretErrExit = await runBenchmarkCommandV1(
        repo,
        { outPath: join(repo, `leak-${synthGhSecret}\x1b[31m-end.json`), record: false, format: "json" },
        streams,
        fastSuiteOpts,
      );
      expect(secretErrExit).toBe(2);
      const errText = stderr.join("");
      expect(errText).not.toContain(synthGhSecret);
      expect(errText).not.toContain("BenchmarkSecretToken");
      expect(errText).not.toContain("\x1b");
      expect(errText).not.toContain(repo);
    } finally {
      if (prevGhToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevGhToken;
    }

    // TOCTOU: symlink swap introduced during execution is rejected before writing
    stderr.length = 0;
    const toctouExit = await runBenchmarkCommandV1(
      repo,
      { outPath: "toctou-dir/out.json", record: false, format: "json" },
      streams,
      {
        runTracks: async () => {
          symlinkSync(outsideDir, join(repo, "toctou-dir"), process.platform === "win32" ? "junction" : "dir");
          return [computeBenchmarkTrackMetricsV1("review", [{ expectedPositive: true, actualPositive: true }], 1)];
        },
      },
    );
    expect(toctouExit).toBe(2);
    expect(stderr.join("")).toContain("symbolic link or junction");

    // Unborn HEAD and subdirectory invocations are refused with exit 2
    const unbornRepo = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-bench-unborn-")));
    tempDirs.push(unbornRepo);
    execFileSync("git", ["init", "-q"], { cwd: unbornRepo, stdio: "ignore" });
    stderr.length = 0;
    expect(await runBenchmarkCommandV1(unbornRepo, { record: false, format: "json" }, streams)).toBe(2);

    // Subdirectory invocation refused with exit 2
    stderr.length = 0;
    expect(await runBenchmarkCommandV1(join(repo, "existing-dir"), { record: false, format: "json" }, streams)).toBe(2);

    // CLI dispatcher integration via 1-arg runCli(argv)
    const cliOut: string[] = [];
    const cliErr: string[] = [];
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      cliOut.push(String(chunk));
      return true;
    });
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      cliErr.push(String(chunk));
      return true;
    });
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      cliErr.push(args.map(String).join(" "));
    });
    const prevCwd = process.cwd();
    try {
      process.chdir(repo);
      expect(await runCli(["benchmark", "--bad"])).toBe(2);
      expect(cliErr.join("")).toContain("Unexpected option");

      cliOut.length = 0;
      expect(await runCli(["benchmark", "--format", "json"])).toBe(0);
      expect(JSON.parse(cliOut.join("")).outcome).toBe("COMPLETE");

      cliErr.length = 0;
      expect(await runCli(["benchmark", "--out", "../escape.json"])).toBe(2);
      expect(cliErr.join("")).toContain("ascout benchmark:");

      // Non-git security and benchmark fallthrough cover src/cli.ts command switch
      process.chdir(outsideDir);
      expect(await runCli(["security", "--format", "json"])).toBe(4);
      expect(await runCli(["benchmark", "--format", "json"])).toBe(2);
    } finally {
      process.chdir(prevCwd);
      outSpy.mockRestore();
      errSpy.mockRestore();
      consoleErrSpy.mockRestore();
    }
  }, 240_000);
});
