import { describe, expect, it } from "vitest";

import {
  computeV06OverallOutcome,
  runAscoutBenchV06,
  summarizeBenchmarkTrackV06,
} from "../src/benchmark/v06-suite.js";

describe("Wave I: AscoutBench v0.6 Multi-Language, Adversarial Hardening & Scalability", () => {
  it("achieves 100% precision/recall with 0 false positives across all v0.6 tracks and 200-file telemetry", async () => {
    const prevGit = process.env.GIT_TEST_DUMMY_ENV;
    process.env.GIT_TEST_DUMMY_ENV = "ignored";
    try {
      const report = await runAscoutBenchV06();

      expect(report.schema_version).toBe(1);
      expect(report.corpus_version).toBe("0.6.0");
      expect(report.outcome).toBe("PASS");
      expect(report.tracks).toHaveLength(6);
      for (const track of report.tracks) {
        expect(track.status, track.track).toBe("PASS");
        expect(track.precision, track.track).toBe(1);
        expect(track.recall, track.track).toBe(1);
        expect(track.fpr, track.track).toBe(0);
        expect(track.fnr, track.track).toBe(0);
        expect(track.holdout_passed, track.track).toBe(track.holdout_total);
      }

      expect(report.aggregate.precision).toBe(1);
      expect(report.aggregate.recall).toBe(1);
      expect(report.aggregate.tpr).toBe(1);
      expect(report.aggregate.f1).toBe(1);
      expect(report.aggregate.fpr).toBe(0);
      expect(report.aggregate.fnr).toBe(0);
      expect(report.aggregate.hard_negatives_total).toBeGreaterThanOrEqual(6);
      expect(report.aggregate.hard_negatives_passed).toBe(report.aggregate.hard_negatives_total);

      expect(report.scalability.files_generated).toBe(200);
      expect(report.scalability.reparsed_cold).toBe(200);
      expect(report.scalability.reused_warm).toBe(200);
      expect(report.scalability.reparsed_delta).toBe(1);
      expect(report.scalability.reused_delta).toBe(199);
      expect(report.scalability.files_per_sec).toBeGreaterThan(0);
      expect(report.scalability.rss_mb).toBeGreaterThan(0);
      expect(report.scalability.deterministic_digest_match).toBe(true);

      const second = await runAscoutBenchV06();
      expect(second.report_digest).toBe(report.report_digest);
    } finally {
      if (prevGit === undefined) {
        delete process.env.GIT_TEST_DUMMY_ENV;
      } else {
        process.env.GIT_TEST_DUMMY_ENV = prevGit;
      }
    }
  }, 60_000);

  it("handles empty, zero-precision, zero-recall, and mixed failure ratios deterministically", () => {
    const empty = summarizeBenchmarkTrackV06("repo_intelligence", [], 5);
    expect(empty.status).toBe("PASS");
    expect(empty.precision).toBe(1);
    expect(empty.recall).toBe(1);
    expect(empty.f1).toBe(1);
    expect(empty.fpr).toBe(0);
    expect(empty.fnr).toBe(0);

    const allMissed = summarizeBenchmarkTrackV06(
      "cfg_taint_multilang",
      [
        { id: "fn1", expected: "positive", detected: false, passed: false, holdout: true },
        { id: "fp1", expected: "negative", detected: true, passed: false, holdout: false },
      ],
      10,
    );
    expect(allMissed.status).toBe("FAIL");
    expect(allMissed.tp).toBe(0);
    expect(allMissed.fn).toBe(1);
    expect(allMissed.fp).toBe(1);
    expect(allMissed.precision).toBe(0);
    expect(allMissed.recall).toBe(0);
    expect(allMissed.f1).toBe(0);
    expect(allMissed.fpr).toBe(1);
    expect(allMissed.fnr).toBe(1);
    expect(allMissed.holdout_total).toBe(1);
    expect(allMissed.holdout_passed).toBe(0);

    const healthyScale = {
      files_generated: 200,
      reparsed_cold: 200,
      reused_warm: 200,
      reparsed_delta: 1,
      reused_delta: 199,
      cold_index_ms: 100,
      warm_index_ms: 10,
      incremental_edit_ms: 5,
      files_per_sec: 2000,
      heap_delta_kb: 0,
      rss_mb: 64,
      deterministic_digest_match: true,
    };
    expect(computeV06OverallOutcome([empty], healthyScale)).toBe("PASS");
    expect(computeV06OverallOutcome([allMissed], healthyScale)).toBe("FAIL");
    expect(computeV06OverallOutcome([empty], { ...healthyScale, reused_delta: 10 })).toBe("FAIL");
  });
});
