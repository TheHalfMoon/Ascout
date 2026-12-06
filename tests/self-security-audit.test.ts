import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { runSecurityAuditV1 } from "../src/assurance/security/audit-engine.js";

const REPO_ROOT = resolve(__dirname, "..");

describe("Ascout self-assurance security audit", () => {
  it("produces 0 deterministic security findings across Ascout's own repository", async () => {
    const outcome = await runSecurityAuditV1(REPO_ROOT, { gitleaksPath: null });
    expect(outcome.kind).toBe("report");
    if (outcome.kind === "report") {
      expect(outcome.report.counts.total, JSON.stringify(outcome.report.findings)).toBe(0);
      expect(outcome.report.findings).toEqual([]);
      expect(outcome.report.outcome).toBe("INCOMPLETE");
      expect(outcome.report.exit_code).toBe(4);
      expect(outcome.report.coverage.scanned_file_count).toBeGreaterThan(500);
    }
  }, 120_000);
});
