import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runDeterministicReviewV2 } from "../assurance/review/deterministic-review.js";
import { runSecurityAuditV1 } from "../assurance/security/audit-engine.js";
import { hasSourceDriftedV1, verifyClaimsV1 } from "../assurance/verify/claim-verifier.js";
import { composeSourceState } from "../check.js";
import { canonicalRepositoryRoot } from "../discovery.js";
import { getCasObjectV1, sha256HexV1 } from "../evidence/cas-store.js";
import {
  listEvidenceManifestsV1,
  recordEvidenceV1,
  verifyEvidenceV1,
  type EvidenceSourceIdentityV1,
} from "../evidence/manifest.js";
import { refuseUnsupportedRepository } from "../git.js";
import { evaluateReleaseReadinessV1 } from "../quality/release-command.js";
import type { SourceStateV1 } from "../receipt/model.js";
import { escapeTerminalText } from "../terminal-text.js";
import { ASCOUT_PACKAGE_VERSION } from "../version.js";

export const BENCHMARK_REPORT_SCHEMA_VERSION = 1 as const;

export type BenchmarkTrackIdV1 =
  | "review"
  | "security"
  | "evidence_integrity"
  | "claim_verify"
  | "release_readiness";

export interface BenchmarkTrackMetricsV1 {
  readonly track: BenchmarkTrackIdV1;
  readonly cases_total: number;
  readonly cases_passed: number;
  readonly tp: number;
  readonly fp: number;
  readonly fn: number;
  readonly tn: number;
  readonly precision: number;
  readonly recall: number;
  readonly duration_ms: number;
  readonly status: "PASS" | "FAIL";
}

export interface BenchmarkSuiteReportV1 {
  readonly schema_version: typeof BENCHMARK_REPORT_SCHEMA_VERSION;
  readonly kind: "benchmark";
  readonly ascout_version: string;
  readonly source_identity: string;
  readonly source_drifted: boolean;
  readonly outcome: "COMPLETE" | "FINDINGS" | "SOURCE_DRIFT";
  readonly exit_code: 0 | 1 | 3;
  readonly reason_code: string;
  readonly reason_text: string;
  readonly total_duration_ms: number;
  readonly tracks: readonly BenchmarkTrackMetricsV1[];
  readonly limitations: readonly string[];
  readonly evidence_id?: string;
}

export interface RunBenchmarkOptionsV1 {
  readonly record?: boolean;
  readonly readSourceState?: (repoRoot: string) => SourceStateV1;
  readonly runTracks?: () => Promise<readonly BenchmarkTrackMetricsV1[]>;
}

function sanitizedGitSubprocessEnv(): NodeJS.ProcessEnv {
  const clean: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith("GIT_")) {
      clean[k] = v;
    }
  }
  return clean;
}

function initGitRepoFixture(dir: string): void {
  mkdirSync(dir, { recursive: true });
  const env = sanitizedGitSubprocessEnv();
  const git = (args: readonly string[]) =>
    execFileSync("git", args, { cwd: dir, env, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.name", "Ascout Benchmark"]);
  git(["config", "user.email", "bench@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, "README.md"), "# benchmark fixture\n", "utf8");
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);
}

/**
 * Computes deterministic TP/FP/FN/TN confusion counts and precision/recall for a benchmark track.
 */
export function computeBenchmarkTrackMetricsV1(
  track: BenchmarkTrackIdV1,
  observations: readonly { readonly expectedPositive: boolean; readonly actualPositive: boolean }[],
  durationMs: number,
): BenchmarkTrackMetricsV1 {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const obs of observations) {
    if (obs.expectedPositive && obs.actualPositive) tp += 1;
    else if (!obs.expectedPositive && obs.actualPositive) fp += 1;
    else if (obs.expectedPositive && !obs.actualPositive) fn += 1;
    else tn += 1;
  }
  const precision = tp + fp === 0 ? 1 : Number((tp / (tp + fp)).toFixed(4));
  const recall = tp + fn === 0 ? 1 : Number((tp / (tp + fn)).toFixed(4));
  const casesPassed = tp + tn;
  return {
    track,
    cases_total: observations.length,
    cases_passed: casesPassed,
    tp,
    fp,
    fn,
    tn,
    precision,
    recall,
    duration_ms: durationMs,
    status: fp === 0 && fn === 0 ? "PASS" : "FAIL",
  };
}

/**
 * Assembles the final deterministic benchmark report from completed track metrics and source state.
 */
export function assembleBenchmarkReportV1(
  tracks: readonly BenchmarkTrackMetricsV1[],
  sourceIdentity: string,
  drifted: boolean,
  totalDurationMs: number,
): BenchmarkSuiteReportV1 {
  const limitations = [
    "Evaluated on seeded local synthetic corpora; measures deterministic engine regression fidelity rather than open-world recall or human review equivalence.",
    "Zero external AI inference, cloud telemetry, or live Playwright browser launches executed in this offline suite.",
  ];

  if (drifted) {
    return {
      schema_version: BENCHMARK_REPORT_SCHEMA_VERSION,
      kind: "benchmark",
      ascout_version: ASCOUT_PACKAGE_VERSION,
      source_identity: sourceIdentity,
      source_drifted: true,
      outcome: "SOURCE_DRIFT",
      exit_code: 3,
      reason_code: "SOURCE_DRIFT",
      reason_text: "Repository changed while running ascout benchmark; results discarded.",
      total_duration_ms: totalDurationMs,
      tracks: [],
      limitations,
    };
  }

  const allPassed = tracks.every((t) => t.status === "PASS");
  const passedTracks = tracks.filter((t) => t.status === "PASS").length;
  return {
    schema_version: BENCHMARK_REPORT_SCHEMA_VERSION,
    kind: "benchmark",
    ascout_version: ASCOUT_PACKAGE_VERSION,
    source_identity: sourceIdentity,
    source_drifted: false,
    outcome: allPassed ? "COMPLETE" : "FINDINGS",
    exit_code: allPassed ? 0 : 1,
    reason_code: allPassed ? "BENCHMARK_ALL_PASSED" : "BENCHMARK_REGRESSION_DETECTED",
    reason_text: allPassed
      ? `All ${tracks.length} deterministic benchmark tracks passed in ${totalDurationMs}ms.`
      : `${tracks.length - passedTracks} of ${tracks.length} deterministic benchmark track(s) failed precision/recall assertions.`,
    total_duration_ms: totalDurationMs,
    tracks,
    limitations,
  };
}

function evaluateReviewTrackV1(): BenchmarkTrackMetricsV1 {
  const started = Date.now();
  const cleanReport = runDeterministicReviewV2({
    target_id: "bench-clean",
    head_sha: "a".repeat(40),
    scope_kind: "working_tree_vs_head",
    base_ref: "HEAD",
    files: [
      {
        path: "src/math.ts",
        change_kind: "modified",
        line_semantics: "text",
        changed_new_line_ranges: [{ start_line: 1, end_line: 1 }],
        content: "export const add = (a: number, b: number) => a + b;\n",
      },
    ],
  });
  const pySwallowReport = runDeterministicReviewV2({
    target_id: "bench-py-swallow",
    head_sha: "a".repeat(40),
    scope_kind: "working_tree_vs_head",
    base_ref: "HEAD",
    files: [
      {
        path: "app/handler.py",
        change_kind: "added",
        line_semantics: "text",
        changed_new_line_ranges: [{ start_line: 1, end_line: 3 }],
        content: "try:\n  run()\nexcept: pass\n",
      },
    ],
  });
  const shEvalReport = runDeterministicReviewV2({
    target_id: "bench-sh-eval",
    head_sha: "a".repeat(40),
    scope_kind: "working_tree_vs_head",
    base_ref: "HEAD",
    files: [
      {
        path: "scripts/deploy.sh",
        change_kind: "added",
        line_semantics: "text",
        changed_new_line_ranges: [{ start_line: 1, end_line: 1 }],
        content: "eval \"$USER_ARG\"\n",
      },
    ],
  });
  return computeBenchmarkTrackMetricsV1(
    "review",
    [
      { expectedPositive: false, actualPositive: cleanReport.findings.length > 0 },
      { expectedPositive: true, actualPositive: pySwallowReport.findings.some((f) => f.rule_id === "REV004") },
      { expectedPositive: true, actualPositive: shEvalReport.findings.some((f) => f.rule_id === "REV002") },
    ],
    Date.now() - started,
  );
}

async function evaluateSecurityTrackV1(scratchRoot: string): Promise<BenchmarkTrackMetricsV1> {
  const started = Date.now();
  const cleanRepo = join(scratchRoot, "sec-clean");
  initGitRepoFixture(cleanRepo);
  mkdirSync(join(cleanRepo, "src"), { recursive: true });
  writeFileSync(join(cleanRepo, "src", "safe.ts"), "export function sum(x: number): number { return x + 1; }\n", "utf8");
  const cleanOut = await runSecurityAuditV1(cleanRepo, { gitleaksPath: null });

  const vulnRepo = join(scratchRoot, "sec-vuln");
  initGitRepoFixture(vulnRepo);
  mkdirSync(join(vulnRepo, "src"), { recursive: true });
  const synthSecret = ["ghp", "_", "1234567890abcdef", "1234567890abcdef1234"].join("");
  const vulnCode = [
    `import { createHash } from "node:crypto";`,
    `const token = "${synthSecret}";`,
    `export function hashVal(s: string) { return createHash("md5").update(s + token).digest("hex"); }`,
    `export function runDyn(code: string) { return ${["ev", "al"].join("")}(code); }`,
    "",
  ].join("\n");
  writeFileSync(join(vulnRepo, "src", "unsafe.ts"), vulnCode, "utf8");
  const vulnOut = await runSecurityAuditV1(vulnRepo, { gitleaksPath: null });

  const cleanFlagged = [cleanOut]
    .filter((o): o is Extract<typeof o, { readonly kind: "report" }> => o.kind === "report")
    .some((r) => r.report.findings.length > 0);
  const vulnRuleIds = new Set(
    [vulnOut]
      .filter((o): o is Extract<typeof o, { readonly kind: "report" }> => o.kind === "report")
      .flatMap((r) => r.report.findings.map((f) => f.rule_id)),
  );
  const vulnCaught = ["SEC001", "SEC007", "SEC008"].every((id) => vulnRuleIds.has(id));

  return computeBenchmarkTrackMetricsV1(
    "security",
    [
      { expectedPositive: false, actualPositive: cleanFlagged },
      { expectedPositive: true, actualPositive: vulnCaught },
    ],
    Date.now() - started,
  );
}

async function evaluateEvidenceTrackV1(scratchRoot: string): Promise<BenchmarkTrackMetricsV1> {
  const started = Date.now();
  const evRepo = join(scratchRoot, "ev-repo");
  initGitRepoFixture(evRepo);
  const first = await recordEvidenceV1(evRepo, {
    kind: "check",
    verdict: "PASS",
    exit_code: 0,
    summary: "clean check",
    payload: { passed: true },
    created_at: "2026-01-01T00:00:01.000Z",
  });
  const second = await recordEvidenceV1(evRepo, {
    kind: "review",
    verdict: "COMPLETE",
    exit_code: 0,
    summary: "clean review",
    payload: { findings: [] },
    created_at: "2026-01-01T00:00:02.000Z",
  });
  const intact = verifyEvidenceV1(evRepo, "all");

  // Mutate second CAS object directly to verify tamper detection
  const objPath = join(evRepo, ".ascout", "objects", "sha256", second.payload_sha256.slice(0, 2), second.payload_sha256);
  const origBytes = readFileSync(objPath);
  const tamperedBytes = Buffer.from(origBytes);
  tamperedBytes[0] = (tamperedBytes[0]! + 1) & 0xff;
  writeFileSync(objPath, tamperedBytes);
  const tamperedObjVerify = verifyEvidenceV1(evRepo, second.evidence_id);
  writeFileSync(objPath, origBytes);

  // Corrupt parent link in first manifest copy -> chain tamper detection
  const firstPath = join(evRepo, ".ascout", "evidence", `${first.evidence_id}.json`);
  const origFirst = readFileSync(firstPath, "utf8");
  const parsed = JSON.parse(origFirst) as Record<string, unknown>;
  parsed.summary = "mutated summary";
  writeFileSync(firstPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  const tamperedManifestVerify = verifyEvidenceV1(evRepo, second.evidence_id);
  const intactChecks = [
    intact.status === "CONTENT_INTEGRITY_VERIFIED",
    listEvidenceManifestsV1(evRepo).manifests.length === 2,
    getCasObjectV1(evRepo, second.payload_sha256).ok,
    sha256HexV1(origBytes) === second.payload_sha256,
  ];

  return computeBenchmarkTrackMetricsV1(
    "evidence_integrity",
    [
      { expectedPositive: false, actualPositive: intactChecks.includes(false) },
      { expectedPositive: true, actualPositive: tamperedObjVerify.status === "TAMPERED" },
      { expectedPositive: true, actualPositive: tamperedManifestVerify.status === "TAMPERED" },
    ],
    Date.now() - started,
  );
}

async function evaluateClaimVerifyTrackV1(scratchRoot: string): Promise<BenchmarkTrackMetricsV1> {
  const started = Date.now();
  const repo = join(scratchRoot, "claim-repo");
  initGitRepoFixture(repo);
  writeFileSync(join(repo, "changed.ts"), "export const x = 1;\n", "utf8");

  // Case 1: Valid source-bound check PASS -> VERIFIED (negative for contradiction)
  await recordEvidenceV1(repo, {
    kind: "check",
    verdict: "PASS",
    exit_code: 0,
    summary: "all checks green",
    payload: { exit_code: 0 },
    created_at: "2026-01-01T00:00:01.000Z",
  });
  const okRep = await verifyClaimsV1(repo, "ok.json", {
    version: 1,
    claims: [
      { id: "c1", kind: "files_changed", paths: ["changed.ts"] },
      { id: "c2", kind: "tests_passed" },
    ],
  });

  // Case 2: Deterministic failing test evidence contradicts claim -> REFUTED (positive)
  await recordEvidenceV1(repo, {
    kind: "check",
    verdict: "FAIL",
    exit_code: 1,
    summary: "test failed",
    payload: { exit_code: 1 },
    created_at: "2026-01-01T00:00:02.000Z",
  });
  const refutedRep = await verifyClaimsV1(repo, "refute.json", {
    version: 1,
    claims: [{ id: "c1", kind: "tests_passed" }],
  });

  // Case 3: Heuristic security exit 1 MUST stay INCOMPLETE, never REFUTED
  await recordEvidenceV1(repo, {
    kind: "security",
    verdict: "FINDINGS",
    exit_code: 1,
    summary: "advisory match",
    payload: { findings: 1 },
    created_at: "2026-01-01T00:00:03.000Z",
  });
  const secRep = await verifyClaimsV1(repo, "sec.json", {
    version: 1,
    claims: [{ id: "c1", kind: "security_clean" }],
  });

  return computeBenchmarkTrackMetricsV1(
    "claim_verify",
    [
      { expectedPositive: false, actualPositive: okRep.verdict !== "VERIFIED" },
      {
        expectedPositive: true,
        actualPositive: [refutedRep.verdict === "REFUTED", refutedRep.contradicting_evidence_refs.length > 0].every(Boolean),
      },
      {
        expectedPositive: false,
        actualPositive: [secRep.verdict === "REFUTED", secRep.verdict !== "INCOMPLETE"].includes(true),
      },
    ],
    Date.now() - started,
  );
}

async function evaluateReleaseTrackV1(scratchRoot: string): Promise<BenchmarkTrackMetricsV1> {
  const started = Date.now();
  const readyRepo = join(scratchRoot, "rel-ready");
  initGitRepoFixture(readyRepo);
  await recordEvidenceV1(readyRepo, { kind: "check", verdict: "PASS", exit_code: 0, summary: "check pass", payload: { ok: true } });
  await recordEvidenceV1(readyRepo, { kind: "review", verdict: "COMPLETE", exit_code: 0, summary: "review pass", payload: { ok: true } });
  await recordEvidenceV1(readyRepo, { kind: "security", verdict: "PASS", exit_code: 0, summary: "sec pass", payload: { ok: true } });
  const readyRes = await evaluateReleaseReadinessV1(readyRepo, { record: false });

  const blockedRepo = join(scratchRoot, "rel-blocked");
  initGitRepoFixture(blockedRepo);
  await recordEvidenceV1(blockedRepo, { kind: "check", verdict: "PASS", exit_code: 0, summary: "check pass", payload: { ok: true } });
  await recordEvidenceV1(blockedRepo, { kind: "review", verdict: "COMPLETE", exit_code: 0, summary: "review pass", payload: { ok: true } });
  await recordEvidenceV1(blockedRepo, { kind: "security", verdict: "FINDINGS", exit_code: 1, summary: "sec fail", payload: { ok: false } });
  const blockedRes = await evaluateReleaseReadinessV1(blockedRepo, { record: false });

  const incRepo = join(scratchRoot, "rel-incomplete");
  initGitRepoFixture(incRepo);
  await recordEvidenceV1(incRepo, { kind: "check", verdict: "PASS", exit_code: 0, summary: "check pass", payload: { ok: true } });
  const incRes = await evaluateReleaseReadinessV1(incRepo, { record: false });

  return computeBenchmarkTrackMetricsV1(
    "release_readiness",
    [
      { expectedPositive: false, actualPositive: readyRes.verdict !== "READY" },
      { expectedPositive: true, actualPositive: blockedRes.verdict === "BLOCKED" },
      { expectedPositive: true, actualPositive: incRes.verdict === "INCOMPLETE" },
    ],
    Date.now() - started,
  );
}

/**
 * Executes Ascout's deterministic offline self-qualification benchmark across review, security,
 * CAS evidence integrity, claim verification, and release readiness (<5s, zero network/AI APIs).
 */
export async function runBenchmarkSuiteV1(
  repoRoot: string,
  options: RunBenchmarkOptionsV1 = {},
): Promise<BenchmarkSuiteReportV1> {
  const canonicalRoot = canonicalRepositoryRoot(repoRoot);
  refuseUnsupportedRepository(canonicalRoot);

  const readSource = options.readSourceState ?? composeSourceState;
  const startSource = readSource(canonicalRoot);
  const startEvidenceSource: EvidenceSourceIdentityV1 = {
    head_sha: startSource.head_sha,
    detached: startSource.detached,
    worktree_tree_digest: startSource.tree_digest,
    dirty: startSource.unstaged_changed_count > 0 || startSource.included_untracked_count > 0,
  };
  const sourceIdentity = `${startSource.head_sha}:${startSource.tree_digest}`;
  const suiteStartedAt = Date.now();
  let tracks: readonly BenchmarkTrackMetricsV1[];
  if (options.runTracks !== undefined) {
    tracks = await options.runTracks();
  } else {
    const scratchRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-bench-")));
    try {
      tracks = [
        evaluateReviewTrackV1(),
        await evaluateSecurityTrackV1(scratchRoot),
        await evaluateEvidenceTrackV1(scratchRoot),
        await evaluateClaimVerifyTrackV1(scratchRoot),
        await evaluateReleaseTrackV1(scratchRoot),
      ];
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  const endSource = readSource(canonicalRoot);
  const drifted = hasSourceDriftedV1(startSource, endSource);
  const totalDurationMs = Date.now() - suiteStartedAt;
  let report = assembleBenchmarkReportV1(tracks, sourceIdentity, drifted, totalDurationMs);

  if (options.record === true && !report.source_drifted) {
    const rec = await recordEvidenceV1(canonicalRoot, {
      kind: "benchmark",
      verdict: report.outcome,
      exit_code: report.exit_code,
      summary: report.reason_text,
      payload: report,
      source: startEvidenceSource,
    });
    report = { ...report, evidence_id: rec.evidence_id };
  }

  return report;
}

export function renderBenchmarkTerminalV1(report: BenchmarkSuiteReportV1): string {
  const lines = [
    `=== Ascout Benchmark (${escapeTerminalText(report.outcome)}) ===`,
    `source: ${escapeTerminalText(report.source_identity)}`,
    `duration: ${report.total_duration_ms}ms`,
    `detail: ${escapeTerminalText(report.reason_text)}`,
  ];
  for (const t of report.tracks) {
    lines.push(
      `  [${t.status}] ${t.track}: ${t.cases_passed}/${t.cases_total} (TP=${t.tp}, FP=${t.fp}, FN=${t.fn}, TN=${t.tn}, P=${t.precision}, R=${t.recall}, ${t.duration_ms}ms)`,
    );
  }
  if (report.evidence_id !== undefined) {
    lines.push(`evidence recorded: ${escapeTerminalText(report.evidence_id)}`);
  }
  return lines.join("\n");
}

export function renderBenchmarkMarkdownV1(report: BenchmarkSuiteReportV1): string {
  const rows = report.tracks.map(
    (t) =>
      `| ${t.track} | ${t.status} | ${t.cases_passed}/${t.cases_total} | ${t.tp} | ${t.fp} | ${t.fn} | ${t.tn} | ${t.precision} | ${t.recall} | ${t.duration_ms}ms |`,
  );
  return [
    "# Ascout Benchmark Results",
    "",
    `- **Outcome:** \`${escapeTerminalText(report.outcome)}\` (\`${escapeTerminalText(report.reason_code)}\`)`,
    `- **Ascout version:** \`${escapeTerminalText(report.ascout_version)}\``,
    `- **Source identity:** \`${escapeTerminalText(report.source_identity)}\``,
    `- **Total duration:** ${report.total_duration_ms}ms`,
    ...(report.evidence_id === undefined ? [] : [`- **Evidence ID:** \`${escapeTerminalText(report.evidence_id)}\``]),
    "",
    "| Track | Status | Cases Passed | TP | FP | FN | TN | Precision | Recall | Duration |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    "",
    "## Limitations",
    "",
    ...report.limitations.map((l) => `- ${escapeTerminalText(l)}`),
    "",
  ].join("\n");
}
