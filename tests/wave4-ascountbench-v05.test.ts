import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  assembleBenchmarkReportV1,
  computeBenchmarkTrackMetricsV1,
  extractScannedCountV1,
  renderBenchmarkMarkdownV1,
  renderBenchmarkTerminalV1,
  runBenchmarkSuiteV1,
} from "../src/benchmark/suite.js";

const tempDirs: string[] = [];

function makeTempRepo(prefix = "ascout-wave4-"): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  const git = (args: readonly string[]) =>
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.name", "Ascout Wave4 Test"]);
  git(["config", "user.email", "wave4@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, "README.md"), "# Wave 4 Benchmark Repo\n", "utf8");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe("Wave 4 AscoutBench v0.5 metrics, telemetry & evaluation corpus", () => {
  it("computes F1/TPR including zero-denominator F1 edge case and renders terminal/markdown with & without scalability", async () => {
    const zeroF1 = computeBenchmarkTrackMetricsV1(
      "review",
      [
        { expectedPositive: true, actualPositive: false },
        { expectedPositive: false, actualPositive: true },
      ],
      10,
    );
    expect(zeroF1.precision).toBe(0);
    expect(zeroF1.recall).toBe(0);
    expect(zeroF1.tpr).toBe(0);
    expect(zeroF1.f1).toBe(0);
    expect(zeroF1.status).toBe("FAIL");

    const zeroDenomF1 = computeBenchmarkTrackMetricsV1(
      "review",
      [{ expectedPositive: false, actualPositive: false }],
      5,
    );
    expect(zeroDenomF1.f1).toBe(0);
    expect(zeroDenomF1.precision).toBe(1);
    expect(zeroDenomF1.recall).toBe(1);

    const okTrack = computeBenchmarkTrackMetricsV1(
      "security",
      [
        { expectedPositive: true, actualPositive: true, holdout: true },
        { expectedPositive: false, actualPositive: false },
      ],
      25,
    );
    expect(okTrack.tpr).toBe(1);
    expect(okTrack.f1).toBe(1);

    const drifted = assembleBenchmarkReportV1([okTrack], "h:d", true, 5);
    expect(drifted.corpus_version).toBe("0.5.0");
    expect(drifted.outcome).toBe("SOURCE_DRIFT");

    const withScalability = assembleBenchmarkReportV1([okTrack], "h:d", false, 40, {
      cpuUserMs: 12.5,
      cpuSystemMs: 4.0,
      scratchDiskKb: 512,
      scalability: {
        files_generated: 160,
        shard_count: 2,
        scanned_total: 161,
        duration_ms: 90,
        files_per_sec: 1788.9,
        deterministic_match: true,
      },
    });
    expect(renderBenchmarkTerminalV1(withScalability)).toContain("[scalability] files=161");
    expect(renderBenchmarkMarkdownV1(withScalability)).toContain("## Scalability & Sharded Determinism");

    const plain = assembleBenchmarkReportV1([okTrack], "h:d", false, 15);
    expect(renderBenchmarkTerminalV1(plain)).not.toContain("[scalability]");
    expect(renderBenchmarkMarkdownV1(plain)).not.toContain("## Scalability & Sharded Determinism");

    const customSuite = await runBenchmarkSuiteV1(makeTempRepo(), {
      record: false,
      runTracks: async () => [okTrack],
    });
    expect(customSuite.scalability).toBeUndefined();
    expect(customSuite.outcome).toBe("COMPLETE");
    expect(() => extractScannedCountV1({ kind: "error", message: "boom" }, "shard-test")).toThrow(
      /Scalability audit \(shard-test\) failed to produce a report/,
    );
  }, 60_000);

  it("runs AscoutBench v0.5 across >= 90 cases, >= 25 holdouts, and 160-file sharded scalability cleanly", async () => {
    const repo = makeTempRepo();
    const report = await runBenchmarkSuiteV1(repo, { record: false });

    expect(report.corpus_version).toBe("0.5.0");
    expect(report.outcome).toBe("COMPLETE");
    expect(report.exit_code).toBe(0);
    expect(report.tracks).toHaveLength(5);
    expect(report.resource_usage.heap_used_mb).toBeGreaterThan(0);
    expect(report.resource_usage.cpu_user_ms).toBeGreaterThanOrEqual(0);
    expect(report.resource_usage.cpu_system_ms).toBeGreaterThanOrEqual(0);
    expect(report.resource_usage.scratch_disk_kb).toBeGreaterThan(0);

    let totalCases = 0;
    let totalHoldouts = 0;
    for (const track of report.tracks) {
      expect(track.status).toBe("PASS");
      expect(track.precision).toBe(1);
      expect(track.recall).toBe(1);
      expect(track.tpr).toBe(1);
      expect(track.f1).toBe(1);
      expect(track.fpr).toBe(0);
      expect(track.fnr).toBe(0);
      totalCases += track.cases_total;
      totalHoldouts += track.holdout_total;
    }
    expect(totalCases).toBeGreaterThanOrEqual(90);
    expect(totalHoldouts).toBeGreaterThanOrEqual(25);

    expect(report.scalability).toBeDefined();
    expect(report.scalability!.files_generated).toBeGreaterThanOrEqual(150);
    expect(report.scalability!.shard_count).toBe(2);
    expect(report.scalability!.deterministic_match).toBe(true);
    expect(report.scalability!.files_per_sec).toBeGreaterThan(0);
  }, 360_000);

  it("executes compare-local-tools.mjs against multi-language fixtures without leaking user paths", () => {
    const outDir = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-cmp-out-")));
    tempDirs.push(outDir);
    const outFile = join(outDir, "comparison.json");
    const distDir = join(outDir, "dist");
    copyFileSync(resolve("package.json"), join(outDir, "package.json"));
    symlinkSync(resolve("node_modules"), join(outDir, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    const tscScript = resolve("node_modules", "typescript", "bin", "tsc");
    execFileSync(process.execPath, [tscScript, "-p", resolve("tsconfig.json"), "--outDir", distDir], {
      cwd: resolve("."),
      stdio: "pipe",
      windowsHide: true,
      timeout: 120_000,
    });
    const scriptPath = resolve("benchmarks", "compare-local-tools.mjs");

    const stdout = execFileSync(process.execPath, [scriptPath, "--cli", join(distDir, "cli.js"), "--out", outFile], {
      encoding: "utf8",
      timeout: 240_000,
    });
    const parsed = JSON.parse(readFileSync(outFile, "utf8")) as {
      schema_version: number;
      tools: {
        ascout_security: { available: boolean; finding_count: number; rule_ids: string[] };
        ascout_review: { available: boolean; finding_count: number; rule_ids: string[] };
        ascout_verify: { available: boolean; verdict: string; predicate_count: number };
        tsc: { available: boolean };
        npm_audit: { available: boolean };
      };
    };
    expect(parsed.schema_version).toBe(2);
    expect(parsed.tools.ascout_security.available).toBe(true);
    expect(parsed.tools.ascout_security.finding_count).toBeGreaterThan(0);
    expect(parsed.tools.ascout_review.available).toBe(true);
    expect(parsed.tools.ascout_review.finding_count).toBeGreaterThan(0);
    expect(parsed.tools.ascout_verify.available).toBe(true);
    expect(parsed.tools.ascout_verify.predicate_count).toBe(2);
    expect(parsed.tools.tsc.available).toBe(true);
    const serialized = readFileSync(outFile, "utf8");
    for (const payload of [stdout, serialized]) {
      expect(payload).not.toContain(outDir);
      expect(payload).not.toContain(process.cwd());
      expect(payload).not.toContain(tmpdir());
      expect(payload).not.toMatch(/[A-Za-z]:(?:\\|\/)/u);
      expect(payload).not.toMatch(/\/(?:Users|home)\//u);
    }
  }, 300_000);
});
