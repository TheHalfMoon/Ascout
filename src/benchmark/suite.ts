import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runDeterministicReviewV2, type DeterministicReviewInputV2 } from "../assurance/review/deterministic-review.js";
import { runSecurityAuditV1 } from "../assurance/security/audit-engine.js";
import type { SecurityAuditFindingV1 } from "../assurance/security/audit-rules.js";
import {
  hasSourceDriftedV1,
  verifyClaimsV1,
  type ClaimPredicateKindV1,
} from "../assurance/verify/claim-verifier.js";
import { composeSourceState } from "../check.js";
import { canonicalRepositoryRoot } from "../discovery.js";
import { casObjectPathV1, getCasObjectV1, sha256HexV1 } from "../evidence/cas-store.js";
import {
  attestEvidenceV1,
  listEvidenceManifestsV1,
  recordEvidenceV1,
  verifyEvidenceAttestationV1,
  verifyEvidenceV1,
  type EvidenceSourceIdentityV1,
} from "../evidence/manifest.js";
import type { DsseEnvelopeV1, TrustedVerificationKeyV1 } from "../evidence/provenance.js";
import { generateEd25519KeyPairV1 } from "../evidence/provenance.js";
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
  readonly tpr: number;
  readonly f1: number;
  readonly fpr: number;
  readonly fnr: number;
  readonly holdout_total: number;
  readonly holdout_passed: number;
  readonly duration_ms: number;
  readonly status: "PASS" | "FAIL";
}

export interface BenchmarkScalabilityMetricsV1 {
  readonly files_generated: number;
  readonly shard_count: number;
  readonly scanned_total: number;
  readonly duration_ms: number;
  readonly files_per_sec: number;
  readonly deterministic_match: boolean;
}

export interface BenchmarkReportExtrasV1 {
  readonly cpuUserMs?: number;
  readonly cpuSystemMs?: number;
  readonly scratchDiskKb?: number;
  readonly scalability?: BenchmarkScalabilityMetricsV1;
}

export interface BenchmarkSuiteReportV1 {
  readonly schema_version: typeof BENCHMARK_REPORT_SCHEMA_VERSION;
  readonly corpus_version: "0.5.0";
  readonly kind: "benchmark";
  readonly ascout_version: string;
  readonly source_identity: string;
  readonly source_drifted: boolean;
  readonly outcome: "COMPLETE" | "FINDINGS" | "SOURCE_DRIFT";
  readonly exit_code: 0 | 1 | 3;
  readonly reason_code: string;
  readonly reason_text: string;
  readonly total_duration_ms: number;
  readonly resource_usage: Readonly<{
    readonly peak_rss_mb: number;
    readonly heap_used_mb: number;
    readonly cpu_user_ms: number;
    readonly cpu_system_ms: number;
    readonly scratch_disk_kb: number;
    readonly node_version: string;
    readonly platform: NodeJS.Platform;
  }>;
  readonly tracks: readonly BenchmarkTrackMetricsV1[];
  readonly scalability?: BenchmarkScalabilityMetricsV1;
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

function toEvidenceSourceV1(state: SourceStateV1): EvidenceSourceIdentityV1 {
  return {
    head_sha: state.head_sha,
    detached: state.detached,
    worktree_tree_digest: state.tree_digest,
    dirty: state.unstaged_changed_count > 0 || state.included_untracked_count > 0,
  };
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

function cloneGitRepoFixture(templateDir: string, destDir: string): void {
  cpSync(templateDir, destDir, { recursive: true });
}

export interface BenchmarkObservationV1 {
  readonly expectedPositive: boolean;
  readonly actualPositive: boolean;
  readonly holdout?: boolean;
}

/**
 * Computes deterministic TP/FP/FN/TN confusion counts, precision, recall, FPR, FNR, and holdout
 * pass tallies for a benchmark track.
 */
export function computeBenchmarkTrackMetricsV1(
  track: BenchmarkTrackIdV1,
  observations: readonly BenchmarkObservationV1[],
  durationMs: number,
): BenchmarkTrackMetricsV1 {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  let holdoutTotal = 0;
  let holdoutPassed = 0;
  for (const obs of observations) {
    const matched = obs.expectedPositive === obs.actualPositive;
    if (obs.holdout === true) {
      holdoutTotal += 1;
      if (matched) holdoutPassed += 1;
    }
    if (obs.expectedPositive && obs.actualPositive) tp += 1;
    else if (!obs.expectedPositive && obs.actualPositive) fp += 1;
    else if (obs.expectedPositive && !obs.actualPositive) fn += 1;
    else tn += 1;
  }
  const precision = tp + fp === 0 ? 1 : Number((tp / (tp + fp)).toFixed(4));
  const recall = tp + fn === 0 ? 1 : Number((tp / (tp + fn)).toFixed(4));
  const tpr = recall;
  const f1Denominator = 2 * tp + fp + fn;
  const f1 = f1Denominator === 0 ? 0 : Number(((2 * tp) / f1Denominator).toFixed(4));
  const fpr = fp + tn === 0 ? 0 : Number((fp / (fp + tn)).toFixed(4));
  const fnr = tp + fn === 0 ? 0 : Number((fn / (tp + fn)).toFixed(4));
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
    tpr,
    f1,
    fpr,
    fnr,
    holdout_total: holdoutTotal,
    holdout_passed: holdoutPassed,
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
  extras: BenchmarkReportExtrasV1 = {},
): BenchmarkSuiteReportV1 {
  const limitations = [
    "Evaluated on seeded local synthetic corpora (including labeled holdout fixtures); measures deterministic engine regression fidelity rather than open-world recall or human review equivalence.",
    "Zero external AI inference, cloud telemetry, or live Playwright browser launches executed in this offline suite.",
  ];
  const resourceUsage = {
    peak_rss_mb: Number((process.resourceUsage().maxRSS / 1024).toFixed(1)),
    heap_used_mb: Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(1)),
    cpu_user_ms: extras.cpuUserMs ?? 0,
    cpu_system_ms: extras.cpuSystemMs ?? 0,
    scratch_disk_kb: extras.scratchDiskKb ?? 0,
    node_version: process.version,
    platform: process.platform,
  };

  if (drifted) {
    return {
      schema_version: BENCHMARK_REPORT_SCHEMA_VERSION,
      corpus_version: "0.5.0",
      kind: "benchmark",
      ascout_version: ASCOUT_PACKAGE_VERSION,
      source_identity: sourceIdentity,
      source_drifted: true,
      outcome: "SOURCE_DRIFT",
      exit_code: 3,
      reason_code: "SOURCE_DRIFT",
      reason_text: "Repository changed while running ascout benchmark; results discarded.",
      total_duration_ms: totalDurationMs,
      resource_usage: resourceUsage,
      tracks: [],
      limitations,
    };
  }

  const allPassed = tracks.every((t) => t.status === "PASS");
  const passedTracks = tracks.filter((t) => t.status === "PASS").length;
  return {
    schema_version: BENCHMARK_REPORT_SCHEMA_VERSION,
    corpus_version: "0.5.0",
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
    resource_usage: resourceUsage,
    tracks,
    ...(extras.scalability === undefined ? {} : { scalability: extras.scalability }),
    limitations,
  };
}

function reviewFixtureFile(
  id: string,
  path: string,
  content: string,
  baseContent?: string,
): DeterministicReviewInputV2 {
  const lineCount = Math.max(1, content.split("\n").length);
  return {
    target_id: id,
    head_sha: "a".repeat(40),
    scope_kind: "working_tree_vs_head",
    base_ref: "HEAD",
    files: [
      {
        path,
        change_kind: "modified",
        line_semantics: "text",
        changed_new_line_ranges: [{ start_line: 1, end_line: lineCount }],
        content,
        ...(baseContent === undefined ? {} : { base_content: baseContent }),
      },
    ],
  };
}

function evaluateReviewTrackV1(): BenchmarkTrackMetricsV1 {
  const started = Date.now();
  const evalFn = ["ev", "al"].join("");
  const newFn = ["new ", "Func", "tion"].join("");
  const execFn = ["ex", "ecSync"].join("");
  const cpMod = ["child_", "process"].join("");
  const dbgKw = ["debug", "ger"].join("");
  const jwtDec = ["jwt.", "decode"].join("");
  const rfSync = ["readFile", "Sync"].join("");
  const transmuteCall = ["std::mem::", "transmute::<u32, f32>"].join("");

  const cleanCases: readonly { readonly id: string; readonly path: string; readonly content: string; readonly holdout?: boolean }[] = [
    { id: "bench-clean-ts", path: "src/math.ts", content: "export const add = (a: number, b: number) => a + b;\n" },
    { id: "bench-clean-py", path: "app/safe.py", content: "def add(a, b):\n    return a + b\n" },
    {
      id: "bench-clean-rs",
      path: "src/lib.rs",
      content: '// danger_accept_invalid_certs(true) in comment\npub fn label() -> &\'static str { "std::mem::transmute" }\n',
      holdout: true,
    },
    {
      id: "bench-clean-js-test",
      path: "tests/math.test.ts",
      content: `import { expect, it } from "${["vi", "test"].join("")}";\nit("adds two numbers", () => {\n  const out = 1 + 2;\n  expect(out).toBe(3);\n});\n`,
      holdout: true,
    },
    {
      id: "bench-clean-py-test",
      path: "tests/test_math.py",
      content: "def test_add():\n    out = 1 + 2\n    assert out == 3\n",
      holdout: true,
    },
    {
      id: "bench-clean-go",
      path: "pkg/add.go",
      content: "package main\nfunc Add(a int, b int) int { return a + b }\n",
      holdout: true,
    },
  ];

  const positiveCases: readonly {
    readonly id: string;
    readonly path: string;
    readonly content: string;
    readonly baseContent?: string;
    readonly expectedRule: string;
    readonly holdout?: boolean;
  }[] = [
    { id: "rev-001", path: "cfg.json", content: '{"a": 1, "a": 2}\n', expectedRule: "REV001" },
    { id: "rev-002-ts", path: "src/dyn.ts", content: `export const fn1 = ${newFn}("return 1");\n`, expectedRule: "REV002" },
    { id: "rev-002-py", path: "app/dyn.py", content: `def run(x):\n    return ${evalFn}(x)\n`, expectedRule: "REV002" },
    { id: "rev-002-sh", path: "scripts/deploy.sh", content: `${evalFn} "$USER_ARG"\n`, expectedRule: "REV002" },
    { id: "rev-003-ts", path: "src/cmd.ts", content: `import { ${execFn} } from "node:${cpMod}";\nexport const run = (a: string) => ${execFn}("ls " + a);\n`, expectedRule: "REV003" },
    { id: "rev-003-rs", path: "src/shell.rs", content: 'use std::process::Command;\npub fn sh(a: &str) {\n  let _ = Command::new("sh").arg("-c").arg(format!("echo {}", a));\n}\n', expectedRule: "REV003", holdout: true },
    { id: "rev-004-ts", path: "src/err.ts", content: "export function noop() { try { return 1; } catch {} }\n", expectedRule: "REV004" },
    { id: "rev-004-py", path: "app/handler.py", content: "try:\n  run()\nexcept: pass\n", expectedRule: "REV004" },
    { id: "rev-005-ts", path: "src/dup.ts", content: "export function sw(x: number) {\n  switch (x) {\n    case 1: return 1;\n    case 1: return 2;\n  }\n}\n", expectedRule: "REV005" },
    { id: "rev-006-ts", path: "src/api.ts", content: "export const kept = 1;\n", baseContent: "export const kept = 1;\nexport const dropped = 2;\n", expectedRule: "REV006" },
    { id: "rev-007-ts", path: "src/fd.ts", content: 'import { openSync } from "node:fs";\nexport const fd = openSync("a.txt", "r");\n', expectedRule: "REV007" },
    { id: "rev-008-ts", path: "src/dbg.ts", content: `export function f() { ${dbgKw}; return 1; }\n`, expectedRule: "REV008", holdout: true },
    { id: "rev-009-ts", path: "src/jwt.ts", content: `export const payload = (tok: string) => ${jwtDec}(tok);\n`, expectedRule: "REV009" },
    { id: "rev-010-ts", path: "src/io.ts", content: `import { ${rfSync} } from "node:fs";\nexport const read = (req: any) => ${rfSync}(req.query.file);\n`, expectedRule: "REV010" },
    { id: "rev-011-ts", path: "src/race.ts", content: `import { existsSync, ${rfSync} } from "node:fs";\nexport function r(p: string) {\n  if (existsSync(p))\n  return ${rfSync}(p);\n}\n`, expectedRule: "REV011" },
    { id: "rev-012-rs", path: "src/cast.rs", content: `pub fn cast(x: u32) -> f32 { ${transmuteCall}(x) }\n`, expectedRule: "REV012", holdout: true },
    { id: "rev-013-js-taut", path: "tests/taut.test.ts", content: 'it("taut", () => {\n  expect(true).toBe(true);\n});\n', expectedRule: "REV013" },
    { id: "rev-013-js-noassert", path: "tests/noassert.test.ts", content: 'it("runs", () => {\n  const x = 1;\n  void x;\n});\n', expectedRule: "REV013", holdout: true },
    { id: "rev-013-py-empty", path: "tests/test_empty.py", content: "def test_empty():\n    pass\n", expectedRule: "REV013", holdout: true },
    { id: "rev-014-js-skip", path: "tests/skip.test.ts", content: 'it.skip("deferred", () => {\n  expect(1 + 2).toBe(3);\n});\n', expectedRule: "REV014" },
    { id: "rev-014-rs-ignore", path: "tests/lib_test.rs", content: "#[test]\n#[ignore]\nfn later() {\n  assert_eq!(1 + 1, 2);\n}\n", expectedRule: "REV014", holdout: true },
    { id: "rev-015-stub", path: "src/stub.ts", content: `export function pay() { throw new Error("${["stub", "not", "implemented"].join(" ")}"); }\n`, expectedRule: "REV015" },
    { id: "rev-016-suppress", path: "src/sup.ts", content: `export const x = 1; // ${["@ts", "-ignore"].join("")}\n`, expectedRule: "REV016" },
    { id: "rev-017-bench", path: "benchmarks/fake.bench.ts", content: `export const stats = { ${["latency", "_ms"].join("")}: 12 };\n`, expectedRule: "REV017" },
    { id: "rev-018-bidi", path: "src/bidi.ts", content: `export const label = "${String.fromCharCode(0x202e)}safe";\n`, expectedRule: "REV018" },
  ];

  const observations: BenchmarkObservationV1[] = [
    ...cleanCases.map((c) => {
      const rep = runDeterministicReviewV2(reviewFixtureFile(c.id, c.path, c.content));
      return {
        expectedPositive: false,
        actualPositive: rep.findings.length > 0,
        ...(c.holdout === true ? { holdout: true } : {}),
      };
    }),
    ...positiveCases.map((c) => {
      const rep = runDeterministicReviewV2(reviewFixtureFile(c.id, c.path, c.content, c.baseContent));
      return {
        expectedPositive: true,
        actualPositive: rep.findings.some((f) => f.rule_id === c.expectedRule),
        ...(c.holdout === true ? { holdout: true } : {}),
      };
    }),
  ];

  return computeBenchmarkTrackMetricsV1("review", observations, Date.now() - started);
}

function collectFindingRuleIds(out: Awaited<ReturnType<typeof runSecurityAuditV1>>): Set<string> {
  return new Set(
    [out]
      .filter((o): o is Extract<typeof o, { readonly kind: "report" }> => o.kind === "report")
      .flatMap((r) => r.report.findings.map((f) => f.rule_id)),
  );
}

function collectFindingList(out: Awaited<ReturnType<typeof runSecurityAuditV1>>): readonly SecurityAuditFindingV1[] {
  return [out]
    .filter((o): o is Extract<typeof o, { readonly kind: "report" }> => o.kind === "report")
    .flatMap((r) => r.report.findings);
}

function hasFindingWithPathSuffixV1(
  findings: readonly SecurityAuditFindingV1[],
  suffix: string,
): boolean {
  return findings.some((f) => f.path.endsWith(suffix));
}

async function evaluateSecurityTrackV1(
  scratchRoot: string,
  templateDir: string,
  templateState: SourceStateV1,
): Promise<BenchmarkTrackMetricsV1> {
  const started = Date.now();
  const observations: BenchmarkObservationV1[] = [];
  const staticSecDeps = {
    readSource: () => ({ head_sha: templateState.head_sha, tree_digest: templateState.tree_digest }),
  };

  // 1. Clean + hard-negative corpus (Python usedforsecurity=False + Rust comment stripping)
  const cleanRepo = join(scratchRoot, "sec-clean");
  cloneGitRepoFixture(templateDir, cleanRepo);
  mkdirSync(join(cleanRepo, "src"), { recursive: true });
  writeFileSync(join(cleanRepo, "src", "safe.ts"), "export function sum(x: number): number { return x + 1; }\n", "utf8");
  writeFileSync(
    join(cleanRepo, "src", "checksum.py"),
    `import hashlib\ndef tag(data: bytes) -> str:\n    return hashlib.${["m", "d5"].join("")}(data, ${["usedforsecurity", "=False"].join("")}).hexdigest()\n`,
    "utf8",
  );
  writeFileSync(
    join(cleanRepo, "src", "lib.rs"),
    `// ${["md5::", "compute"].join("")}(b"comment")\npub fn add(a: i32, b: i32) -> i32 { a + b }\n`,
    "utf8",
  );
  const cleanOut = await runSecurityAuditV1(cleanRepo, { gitleaksPath: null, deps: staticSecDeps });
  const cleanFindings = collectFindingList(cleanOut);
  const cleanRules = collectFindingRuleIds(cleanOut);
  observations.push(
    { expectedPositive: false, actualPositive: cleanFindings.length > 0 },
    { expectedPositive: false, actualPositive: cleanRules.has("SEC007"), holdout: true },
  );

  // 2. Core multi-language vulnerabilities (SEC001..SEC012)
  const coreRepo = join(scratchRoot, "sec-vuln-core");
  cloneGitRepoFixture(templateDir, coreRepo);
  mkdirSync(join(coreRepo, "src"), { recursive: true });
  mkdirSync(join(coreRepo, ".github", "workflows"), { recursive: true });
  const synthSecret = ["ghp", "_", "1234567890abcdef", "1234567890abcdef1234"].join("");
  const evalFn = ["ev", "al"].join("");
  const md5Str = ["m", "d5"].join("");
  const innerHtmlProp = ["inner", "HTML"].join("");
  writeFileSync(
    join(coreRepo, "src", "unsafe.ts"),
    [
      `import { createHash } from "node:crypto";`,
      `const token = "${synthSecret}";`,
      `export function hashVal(s: string) { return createHash("${md5Str}").update(s + token).digest("hex"); }`,
      `export function runDyn(code: string) { return ${evalFn}(code); }`,
      `export function render(el: HTMLElement, h: string) { el.${innerHtmlProp} = h; }`,
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(coreRepo, "src", "app.py"),
    [
      "import yaml, requests",
      "def load_cfg(raw):",
      `    requests.get("https://example.invalid", ${["ver", "ify=False"].join("")})`,
      `    return ${["yaml.", "load"].join("")}(raw)`,
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(coreRepo, ".github", "workflows", "ci.yml"),
    [
      "on: pull_request",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@v4",
      '      - run: echo "${{ github.event.pull_request.title }}"',
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(join(coreRepo, "Dockerfile"), "FROM node:22\nCMD [\"node\", \"index.js\"]\n", "utf8");
  const coreRules = collectFindingRuleIds(await runSecurityAuditV1(coreRepo, { gitleaksPath: null, deps: staticSecDeps }));
  for (const ruleId of ["SEC001", "SEC004", "SEC005", "SEC006", "SEC007", "SEC008", "SEC010", "SEC011", "SEC012"]) {
    observations.push({ expectedPositive: true, actualPositive: coreRules.has(ruleId) });
  }

  // 3. Expanded A10/v0.4 rules (SEC014..SEC020 + Rust net rule)
  const v04Repo = join(scratchRoot, "sec-vuln-v04");
  cloneGitRepoFixture(templateDir, v04Repo);
  mkdirSync(join(v04Repo, "src"), { recursive: true });
  mkdirSync(join(v04Repo, "crates", "api", "src"), { recursive: true });
  const rfSync = ["readFile", "Sync"].join("");
  const jwtDec = ["jwt.", "decode"].join("");
  const regExpCtor = ["new Reg", "Exp"].join("");
  writeFileSync(
    join(v04Repo, "src", "routes.ts"),
    [
      `export const r1 = (req: any) => ${rfSync}(req.query.path);`,
      `export const r2 = (req: any) => fetch(req.query.url);`,
      `export const r3 = (tok: string) => ${jwtDec}(tok);`,
      `export const r4 = () => ({ ${["same", "Site"].join("")}: "none", secure: false });`,
      `export const r5 = (password: string) => createHash("${md5Str}").update(password).digest("hex");`,
      `export const r6 = (req: any) => ${regExpCtor}(req.query.pat);`,
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(v04Repo, "crates", "api", "Cargo.toml"),
    '[package]\nname = "api"\nversion = "0.1.0"\n[dependencies]\ndep = { git = "http://example.invalid/repo.git" }\n',
    "utf8",
  );
  writeFileSync(
    join(v04Repo, "crates", "api", "src", "net.rs"),
    `pub fn client(b: Req) -> Req { b.${["danger_accept_", "invalid_certs"].join("")}(true) }\n`,
    "utf8",
  );
  const v04Out = await runSecurityAuditV1(v04Repo, { gitleaksPath: null, deps: staticSecDeps });
  const v04Rules = collectFindingRuleIds(v04Out);
  const v04Findings = collectFindingList(v04Out);
  for (const ruleId of ["SEC014", "SEC015", "SEC016", "SEC017", "SEC018", "SEC019", "SEC020"]) {
    observations.push({ expectedPositive: true, actualPositive: v04Rules.has(ruleId) });
  }
  observations.push({
    expectedPositive: true,
    actualPositive: v04Findings.some((f) => f.rule_id === "SEC006" && f.path.endsWith("net.rs")),
    holdout: true,
  });

  // 4. Holdout MCP + clean coexistence check
  const holdoutRepo = join(scratchRoot, "sec-holdout");
  cloneGitRepoFixture(templateDir, holdoutRepo);
  mkdirSync(join(holdoutRepo, "src"), { recursive: true });
  writeFileSync(
    join(holdoutRepo, ".mcp.json"),
    JSON.stringify({ mcpServers: { remote: { url: "http://mcp.example.invalid/sse" } } }),
    "utf8",
  );
  writeFileSync(join(holdoutRepo, "src", "clean.ts"), "export const version = 4;\n", "utf8");
  const holdoutFindings = collectFindingList(await runSecurityAuditV1(holdoutRepo, { gitleaksPath: null, deps: staticSecDeps }));
  observations.push(
    { expectedPositive: true, actualPositive: holdoutFindings.some((f) => f.rule_id === "SEC013"), holdout: true },
    { expectedPositive: false, actualPositive: holdoutFindings.some((f) => f.path.endsWith("clean.ts")), holdout: true },
  );

  // 5. Wave 1 / v0.5 security holdout & rule coverage (SEC021..SEC023 + clean workflow/Dockerfile/Cargo.lock)
  const cleanV05Repo = join(scratchRoot, "sec-clean-v05");
  cloneGitRepoFixture(templateDir, cleanV05Repo);
  mkdirSync(join(cleanV05Repo, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(cleanV05Repo, ".github", "workflows", "verify.yml"),
    [
      "on: pull_request",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  ci:",
      "    runs-on: ubuntu-24.04",
      "    steps:",
      "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(cleanV05Repo, "Dockerfile"),
    'FROM node:22.14.0-alpine\nUSER node\nCMD ["node", "index.js"]\n',
    "utf8",
  );
  writeFileSync(
    join(cleanV05Repo, "Cargo.lock"),
    [
      "[[package]]",
      'name = "serde"',
      'version = "1.0.210"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      'checksum = "0000000000000000000000000000000000000000000000000000000000000000"',
      "",
    ].join("\n"),
    "utf8",
  );
  const cleanV05Findings = collectFindingList(await runSecurityAuditV1(cleanV05Repo, { gitleaksPath: null, deps: staticSecDeps }));
  observations.push(
    { expectedPositive: false, actualPositive: hasFindingWithPathSuffixV1(cleanV05Findings, "verify.yml"), holdout: true },
    { expectedPositive: false, actualPositive: hasFindingWithPathSuffixV1(cleanV05Findings, "Dockerfile"), holdout: true },
    { expectedPositive: false, actualPositive: hasFindingWithPathSuffixV1(cleanV05Findings, "Cargo.lock"), holdout: true },
  );

  const vulnV05Repo = join(scratchRoot, "sec-vuln-v05");
  cloneGitRepoFixture(templateDir, vulnV05Repo);
  mkdirSync(join(vulnV05Repo, "src"), { recursive: true });
  mkdirSync(join(vulnV05Repo, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(vulnV05Repo, "src", "bidi.ts"),
    `export const role = "${String.fromCharCode(0x202e)}admin";\n`,
    "utf8",
  );
  writeFileSync(
    join(vulnV05Repo, ".github", "workflows", "ci.yml"),
    [
      "on: pull_request",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-24.04",
      "    steps:",
      "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262",
      "",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(vulnV05Repo, "Dockerfile"),
    'FROM node:latest\nUSER node\nCMD ["node", "index.js"]\n',
    "utf8",
  );
  writeFileSync(
    join(vulnV05Repo, "Cargo.lock"),
    [
      "[[package]]",
      'name = "time"',
      'version = "0.2.10"',
      'source = "registry+https://github.com/rust-lang/crates.io-index"',
      "",
    ].join("\n"),
    "utf8",
  );
  const vulnV05Findings = collectFindingList(await runSecurityAuditV1(vulnV05Repo, { gitleaksPath: null, deps: staticSecDeps }));
  observations.push(
    { expectedPositive: true, actualPositive: vulnV05Findings.some((f) => f.rule_id === "SEC021") },
    {
      expectedPositive: true,
      actualPositive: vulnV05Findings.some((f) => f.rule_id === "SEC022" && f.path.endsWith("ci.yml")),
    },
    {
      expectedPositive: true,
      actualPositive: vulnV05Findings.some((f) => f.rule_id === "SEC022") && hasFindingWithPathSuffixV1(vulnV05Findings, "Dockerfile"),
      holdout: true,
    },
    { expectedPositive: true, actualPositive: vulnV05Findings.some((f) => f.rule_id === "SEC023") },
  );

  return computeBenchmarkTrackMetricsV1("security", observations, Date.now() - started);
}

async function evaluateEvidenceTrackV1(
  scratchRoot: string,
  templateDir: string,
  templateEvSource: EvidenceSourceIdentityV1,
): Promise<BenchmarkTrackMetricsV1> {
  const started = Date.now();
  const evRepo = join(scratchRoot, "ev-repo");
  cloneGitRepoFixture(templateDir, evRepo);
  const first = await recordEvidenceV1(evRepo, {
    kind: "check",
    verdict: "PASS",
    exit_code: 0,
    summary: "clean check",
    payload: { passed: true },
    source: templateEvSource,
    skipLock: true,
    created_at: "2026-01-01T00:00:01.000Z",
  });
  const second = await recordEvidenceV1(evRepo, {
    kind: "review",
    verdict: "COMPLETE",
    exit_code: 0,
    summary: "clean review",
    payload: { findings: [] },
    source: templateEvSource,
    skipLock: true,
    created_at: "2026-01-01T00:00:02.000Z",
  });
  const third = await recordEvidenceV1(evRepo, {
    kind: "browser",
    verdict: "PASS",
    exit_code: 0,
    summary: "browser screenshot",
    payload: { ok: true },
    artifacts: [{ role: "log", media_type: "text/plain", content: "step 1 ok\n" }],
    source: templateEvSource,
    skipLock: true,
    created_at: "2026-01-01T00:00:03.000Z",
  });
  const fourth = await recordEvidenceV1(evRepo, {
    kind: "review",
    verdict: "COMPLETE",
    exit_code: 0,
    summary: "duplicate review payload",
    payload: { findings: [] },
    source: templateEvSource,
    skipLock: true,
    created_at: "2026-01-01T00:00:04.000Z",
  });
  const intact = verifyEvidenceV1(evRepo, "all");

  // Mutate second CAS object directly to verify payload tamper detection
  const objPath = casObjectPathV1(evRepo, second.payload_sha256);
  const origBytes = readFileSync(objPath);
  const tamperedBytes = Buffer.from(origBytes);
  tamperedBytes[0] = (tamperedBytes[0]! + 1) & 0xff;
  writeFileSync(objPath, tamperedBytes);
  const tamperedObjVerify = verifyEvidenceV1(evRepo, second.evidence_id);
  writeFileSync(objPath, origBytes);

  // Mutate artifact CAS object to verify artifact digest verification
  const artSha = third.artifacts[0]!.sha256;
  const artPath = casObjectPathV1(evRepo, artSha);
  const origArtBytes = readFileSync(artPath);
  const badArtBytes = Buffer.from(origArtBytes);
  badArtBytes[0] = (badArtBytes[0]! + 1) & 0xff;
  writeFileSync(artPath, badArtBytes);
  const tamperedArtVerify = verifyEvidenceV1(evRepo, third.evidence_id);
  writeFileSync(artPath, origArtBytes);

  // Corrupt first manifest -> chain tamper detection
  const firstPath = join(evRepo, ".ascout", "evidence", `${first.evidence_id}.json`);
  const parsed = JSON.parse(readFileSync(firstPath, "utf8")) as Record<string, unknown>;
  parsed.summary = "mutated summary";
  writeFileSync(firstPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  const tamperedManifestVerify = verifyEvidenceV1(evRepo, second.evidence_id);

  // Holdout 1: malformed non-JSON manifest listed cleanly in corrupt_files
  writeFileSync(join(evRepo, ".ascout", "evidence", "corrupt-holdout.json"), "{not-json", "utf8");
  const listedWithCorrupt = listEvidenceManifestsV1(evRepo);

  // Holdout 2: missing CAS payload object detected as non-verified
  const missingRepo = join(scratchRoot, "ev-missing");
  cloneGitRepoFixture(templateDir, missingRepo);
  const recMissing = await recordEvidenceV1(missingRepo, {
    kind: "check",
    verdict: "PASS",
    exit_code: 0,
    summary: "missing cas test",
    payload: { unique: 99 },
    source: templateEvSource,
    skipLock: true,
  });
  unlinkSync(casObjectPathV1(missingRepo, recMissing.payload_sha256));
  const missingCasVerify = verifyEvidenceV1(missingRepo, recMissing.evidence_id);

  const dupReport = verifyEvidenceV1(evRepo, fourth.evidence_id);
  const intactChecks = [
    intact.status === "CONTENT_INTEGRITY_VERIFIED",
    listEvidenceManifestsV1(evRepo).manifests.length === 4,
    getCasObjectV1(evRepo, second.payload_sha256).ok,
    sha256HexV1(origBytes) === second.payload_sha256,
  ];

  // Wave 1 cryptographic DSSE / in-toto / SLSA / Sigstore v0.3 provenance verification
  const kp = generateEd25519KeyPairV1();
  const kpOther = generateEd25519KeyPairV1();
  const trustedKeys: readonly TrustedVerificationKeyV1[] = [
    { keyId: kp.keyId, publicKeyPem: kp.publicKeyPem, trustTier: "LOCAL_PINNED_KEY" },
  ];
  const otherKeys: readonly TrustedVerificationKeyV1[] = [
    { keyId: kpOther.keyId, publicKeyPem: kpOther.publicKeyPem, trustTier: "LOCAL_PINNED_KEY" },
  ];
  const dsseAtt = await attestEvidenceV1(evRepo, third.evidence_id, {
    privateKeyPem: kp.privateKeyPem,
    keyTrustTier: "LOCAL_PINNED_KEY",
    nonce: "bench-nonce-1",
  });
  const dsseOk = verifyEvidenceAttestationV1(evRepo, third.evidence_id, dsseAtt.attestation, trustedKeys, {
    expectedNonce: "bench-nonce-1",
  });
  const sigstoreAtt = await attestEvidenceV1(evRepo, fourth.evidence_id, {
    privateKeyPem: kp.privateKeyPem,
    keyTrustTier: "LOCAL_PINNED_KEY",
    format: "sigstore-bundle",
    statementKind: "slsa",
  });
  const sigstoreOk = verifyEvidenceAttestationV1(evRepo, fourth.evidence_id, sigstoreAtt.attestation, trustedKeys);
  const tamperedDsse: DsseEnvelopeV1 = {
    ...(dsseAtt.attestation as DsseEnvelopeV1),
    payload: Buffer.from('{"_type":"tampered"}', "utf8").toString("base64"),
  };
  const tamperedDsseVerify = verifyEvidenceAttestationV1(evRepo, third.evidence_id, tamperedDsse, trustedKeys);
  const wrongKeyVerify = verifyEvidenceAttestationV1(evRepo, third.evidence_id, dsseAtt.attestation, otherKeys);
  const nonceMismatchVerify = verifyEvidenceAttestationV1(evRepo, third.evidence_id, dsseAtt.attestation, trustedKeys, {
    expectedNonce: "wrong-nonce",
  });

  return computeBenchmarkTrackMetricsV1(
    "evidence_integrity",
    [
      { expectedPositive: false, actualPositive: intactChecks.includes(false) },
      { expectedPositive: true, actualPositive: tamperedObjVerify.status === "TAMPERED" },
      { expectedPositive: true, actualPositive: tamperedManifestVerify.status === "TAMPERED" },
      { expectedPositive: true, actualPositive: tamperedArtVerify.status === "TAMPERED" },
      {
        expectedPositive: true,
        actualPositive: dupReport.items.some((item) =>
          item.duplicate_payload_evidence_ids.includes(second.evidence_id),
        ),
      },
      {
        expectedPositive: true,
        actualPositive: listedWithCorrupt.corrupt_files.includes("corrupt-holdout.json"),
        holdout: true,
      },
      { expectedPositive: true, actualPositive: missingCasVerify.status !== "CONTENT_INTEGRITY_VERIFIED", holdout: true },
      { expectedPositive: false, actualPositive: !dsseOk.verified || dsseOk.trust_tier !== "LOCAL_PINNED_KEY" },
      { expectedPositive: false, actualPositive: !sigstoreOk.verified, holdout: true },
      { expectedPositive: true, actualPositive: !tamperedDsseVerify.verified, holdout: true },
      { expectedPositive: true, actualPositive: !wrongKeyVerify.verified, holdout: true },
      { expectedPositive: true, actualPositive: !nonceMismatchVerify.verified, holdout: true },
    ],
    Date.now() - started,
  );
}

async function evaluateClaimVerifyTrackV1(
  scratchRoot: string,
  templateDir: string,
  templateState: SourceStateV1,
  templateEvSource: EvidenceSourceIdentityV1,
): Promise<BenchmarkTrackMetricsV1> {
  const started = Date.now();
  const repo = join(scratchRoot, "claim-repo");
  cloneGitRepoFixture(templateDir, repo);
  writeFileSync(join(repo, "changed.ts"), "export const x = 1;\n", "utf8");
  const claimState = composeSourceState(repo);
  const claimEvSource = toEvidenceSourceV1(claimState);
  const readClaimState = () => claimState;
  const artSha = sha256HexV1(Buffer.from("export const x = 1;\n", "utf8"));

  // Valid source-bound check + build PASS
  await recordEvidenceV1(repo, {
    kind: "check",
    verdict: "PASS",
    exit_code: 0,
    summary: "all checks green",
    payload: {
      exit_code: 0,
      tasks: [
        { task_id: "build", status: "PASS" },
        { task_id: "test", status: "PASS" },
      ],
    },
    source: claimEvSource,
    skipLock: true,
    created_at: "2026-01-01T00:00:01.000Z",
  });
  const validRep = await verifyClaimsV1(
    repo,
    "valid.json",
    {
      version: 1,
      claims: [
        { id: "c1", kind: "files_changed", paths: ["changed.ts"] },
        { id: "c2", kind: "tests_passed" },
        { id: "c3", kind: "build_succeeded" },
        { id: "c4", kind: "artifact_matches_manifest", artifact_path: "changed.ts", expected_sha256: artSha },
      ],
    },
    { readSourceState: readClaimState },
  );
  const validById = new Map(validRep.predicates.map((p) => [p.id, p.classification]));
  const mismatchHeadRep = await verifyClaimsV1(
    repo,
    "head-mismatch.json",
    {
      version: 1,
      claims: [{ id: "c1", kind: "tests_passed", expected_head_sha: "0".repeat(40) }],
    },
    { readSourceState: readClaimState },
  );

  // Deterministic failing test evidence contradicts claim -> REFUTED
  await recordEvidenceV1(repo, {
    kind: "check",
    verdict: "FAIL",
    exit_code: 1,
    summary: "test failed",
    payload: { exit_code: 1 },
    source: claimEvSource,
    skipLock: true,
    created_at: "2026-01-01T00:00:02.000Z",
  });
  const refutedRep = await verifyClaimsV1(
    repo,
    "refute.json",
    {
      version: 1,
      claims: [{ id: "c1", kind: "tests_passed" }],
    },
    { readSourceState: readClaimState },
  );

  // Heuristic security exit 1 MUST stay INCOMPLETE, never REFUTED
  const baseSecRec = await recordEvidenceV1(repo, {
    kind: "security",
    verdict: "FINDINGS",
    exit_code: 1,
    summary: "advisory match",
    payload: { findings: [{ rule_id: "SEC001", path: "changed.ts" }] },
    source: claimEvSource,
    skipLock: true,
    created_at: "2026-01-01T00:00:03.000Z",
  });
  const secRep = await verifyClaimsV1(
    repo,
    "sec.json",
    {
      version: 1,
      claims: [{ id: "c1", kind: "security_clean" }],
    },
    { readSourceState: readClaimState },
  );

  // Narrow lint-only check cannot substantiate tests_passed (holdout)
  const narrowRepo = join(scratchRoot, "claim-narrow");
  cloneGitRepoFixture(templateDir, narrowRepo);
  await recordEvidenceV1(narrowRepo, {
    kind: "check",
    verdict: "PASS",
    exit_code: 0,
    summary: "lint only",
    payload: { tasks: [{ task_id: "lint", status: "PASS" }] },
    source: templateEvSource,
    skipLock: true,
  });
  const narrowRep = await verifyClaimsV1(
    narrowRepo,
    "narrow.json",
    {
      version: 1,
      claims: [{ id: "c1", kind: "tests_passed" }],
    },
    { readSourceState: () => templateState },
  );

  // Fixed vulnerability claim verified against baseline + clean security evidence (holdout)
  const fixedSecRec = await recordEvidenceV1(repo, {
    kind: "security",
    verdict: "PASS",
    exit_code: 0,
    summary: "fixed SEC001",
    payload: { findings: [] },
    source: claimEvSource,
    skipLock: true,
    created_at: "2026-01-01T00:00:04.000Z",
  });
  const fixedRep = await verifyClaimsV1(
    repo,
    "fixed.json",
    {
      version: 1,
      claims: [
        {
          id: "c1",
          kind: "security_vulnerability_fixed",
          rule_id: "SEC001",
          baseline_evidence_id: baseSecRec.evidence_id,
          evidence_id: fixedSecRec.evidence_id,
        },
      ],
    },
    { readSourceState: readClaimState },
  );

  // Wave 1 / v0.5 extended predicate + 6-state classification cases
  const claimV05Repo = join(scratchRoot, "claim-v05");
  cloneGitRepoFixture(templateDir, claimV05Repo);
  unlinkSync(join(claimV05Repo, "README.md"));
  writeFileSync(join(claimV05Repo, "added.ts"), "export const added = 1;\n", "utf8");
  const v05State = composeSourceState(claimV05Repo);
  const v05EvSource = toEvidenceSourceV1(v05State);
  await recordEvidenceV1(claimV05Repo, {
    kind: "check",
    verdict: "PASS",
    exit_code: 0,
    summary: "v05 check pass",
    payload: { tasks: [{ task_id: "test", status: "PASS" }] },
    source: v05EvSource,
    skipLock: true,
  });
  const v05Rep = await verifyClaimsV1(
    claimV05Repo,
    "v05-claims.json",
    {
      version: 1,
      strict_kinds: false,
      claims: [
        { id: "git-ok", kind: "git_commit_verified", commit_sha: v05State.head_sha },
        { id: "git-bad", kind: "git_commit_verified", commit_sha: "0".repeat(40) },
        { id: "add-ok", kind: "files_created", paths: ["added.ts"] },
        { id: "add-bad", kind: "files_created", paths: ["never-created.ts"] },
        { id: "del-ok", kind: "files_deleted", paths: ["README.md"] },
        { id: "unsup", kind: "synthetic_unmapped_kind" as ClaimPredicateKindV1 },
        { id: "insuff", kind: "runtime_healthy" },
        { id: "stale", kind: "tests_passed", expected_head_sha: "b".repeat(40) },
      ],
    },
    { allowUnsupportedClaims: true, readSourceState: () => v05State },
  );
  const v05ById = new Map(v05Rep.predicates.map((p) => [p.id, p.classification]));

  return computeBenchmarkTrackMetricsV1(
    "claim_verify",
    [
      { expectedPositive: false, actualPositive: validRep.verdict !== "VERIFIED" },
      { expectedPositive: false, actualPositive: validById.get("c3") !== "VERIFIED" },
      { expectedPositive: false, actualPositive: validById.get("c4") !== "VERIFIED" },
      {
        expectedPositive: true,
        actualPositive: [refutedRep.verdict === "REFUTED", refutedRep.contradicting_evidence_refs.length > 0].every(Boolean),
      },
      {
        expectedPositive: false,
        actualPositive: [secRep.verdict === "REFUTED", secRep.verdict !== "INCOMPLETE"].includes(true),
      },
      {
        expectedPositive: true,
        actualPositive: narrowRep.predicates.some(
          (p) => p.reason_code === "NARROW_EVIDENCE_NO_TEST_TASK",
        ),
        holdout: true,
      },
      { expectedPositive: true, actualPositive: mismatchHeadRep.verdict !== "VERIFIED", holdout: true },
      { expectedPositive: false, actualPositive: fixedRep.verdict !== "VERIFIED", holdout: true },
      { expectedPositive: false, actualPositive: v05ById.get("git-ok") !== "VERIFIED" },
      { expectedPositive: true, actualPositive: v05ById.get("git-bad") === "REFUTED" },
      { expectedPositive: false, actualPositive: v05ById.get("add-ok") !== "VERIFIED" },
      { expectedPositive: true, actualPositive: v05ById.get("add-bad") === "REFUTED", holdout: true },
      { expectedPositive: false, actualPositive: v05ById.get("del-ok") !== "VERIFIED", holdout: true },
      { expectedPositive: true, actualPositive: v05ById.get("unsup") === "UNSUPPORTED_CLAIM", holdout: true },
      { expectedPositive: true, actualPositive: v05ById.get("insuff") === "INSUFFICIENT_EVIDENCE" },
      { expectedPositive: true, actualPositive: v05ById.get("stale") === "STALE_EVIDENCE", holdout: true },
    ],
    Date.now() - started,
  );
}

async function evaluateReleaseTrackV1(
  scratchRoot: string,
  templateDir: string,
  templateState: SourceStateV1,
  templateEvSource: EvidenceSourceIdentityV1,
): Promise<BenchmarkTrackMetricsV1> {
  const started = Date.now();
  const readTemplateState = () => templateState;

  const readyRepo = join(scratchRoot, "rel-ready");
  cloneGitRepoFixture(templateDir, readyRepo);
  await recordEvidenceV1(readyRepo, { kind: "check", verdict: "PASS", exit_code: 0, summary: "check pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(readyRepo, { kind: "review", verdict: "COMPLETE", exit_code: 0, summary: "review pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(readyRepo, { kind: "security", verdict: "PASS", exit_code: 0, summary: "sec pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  const readyRes = await evaluateReleaseReadinessV1(readyRepo, { record: false, readSourceState: readTemplateState });

  const blockedRepo = join(scratchRoot, "rel-blocked");
  cloneGitRepoFixture(templateDir, blockedRepo);
  await recordEvidenceV1(blockedRepo, { kind: "check", verdict: "PASS", exit_code: 0, summary: "check pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(blockedRepo, { kind: "review", verdict: "COMPLETE", exit_code: 0, summary: "review pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(blockedRepo, { kind: "security", verdict: "FINDINGS", exit_code: 1, summary: "sec fail", payload: { ok: false }, source: templateEvSource, skipLock: true });
  const blockedRes = await evaluateReleaseReadinessV1(blockedRepo, { record: false, readSourceState: readTemplateState });

  const incRepo = join(scratchRoot, "rel-incomplete");
  cloneGitRepoFixture(templateDir, incRepo);
  await recordEvidenceV1(incRepo, { kind: "check", verdict: "PASS", exit_code: 0, summary: "check pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  const incRes = await evaluateReleaseReadinessV1(incRepo, { record: false, readSourceState: readTemplateState });

  // Holdout 1: failing optional browser domain MUST block release (non-masking invariant)
  const optFailRepo = join(scratchRoot, "rel-opt-fail");
  cloneGitRepoFixture(templateDir, optFailRepo);
  await recordEvidenceV1(optFailRepo, { kind: "check", verdict: "PASS", exit_code: 0, summary: "check pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(optFailRepo, { kind: "review", verdict: "COMPLETE", exit_code: 0, summary: "review pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(optFailRepo, { kind: "security", verdict: "PASS", exit_code: 0, summary: "sec pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(optFailRepo, { kind: "browser", verdict: "FAIL", exit_code: 1, summary: "browser fail", payload: { ok: false }, source: templateEvSource, skipLock: true });
  const optFailRes = await evaluateReleaseReadinessV1(optFailRepo, { record: false, readSourceState: readTemplateState });

  // Holdout 2: tampered CAS object in ready store MUST block release
  const tamperRepo = join(scratchRoot, "rel-tamper");
  cloneGitRepoFixture(templateDir, tamperRepo);
  const tamperCheck = await recordEvidenceV1(tamperRepo, { kind: "check", verdict: "PASS", exit_code: 0, summary: "check pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(tamperRepo, { kind: "review", verdict: "COMPLETE", exit_code: 0, summary: "review pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(tamperRepo, { kind: "security", verdict: "PASS", exit_code: 0, summary: "sec pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  writeFileSync(casObjectPathV1(tamperRepo, tamperCheck.payload_sha256), Buffer.from("tampered"), "utf8");
  const tamperRes = await evaluateReleaseReadinessV1(tamperRepo, { record: false, readSourceState: readTemplateState });

  // Holdout 3: stale evidence after source head advances MUST yield INCOMPLETE
  const staleRepo = join(scratchRoot, "rel-stale");
  cloneGitRepoFixture(templateDir, staleRepo);
  await recordEvidenceV1(staleRepo, { kind: "check", verdict: "PASS", exit_code: 0, summary: "check pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(staleRepo, { kind: "review", verdict: "COMPLETE", exit_code: 0, summary: "review pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(staleRepo, { kind: "security", verdict: "PASS", exit_code: 0, summary: "sec pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  const staleRes = await evaluateReleaseReadinessV1(staleRepo, {
    record: false,
    readSourceState: () => ({ ...templateState, head_sha: "b".repeat(40) }),
  });

  // Holdout 4: passing optional browser + verify domains preserves READY
  const optOkRepo = join(scratchRoot, "rel-opt-ok");
  cloneGitRepoFixture(templateDir, optOkRepo);
  await recordEvidenceV1(optOkRepo, { kind: "check", verdict: "PASS", exit_code: 0, summary: "check pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(optOkRepo, { kind: "review", verdict: "COMPLETE", exit_code: 0, summary: "review pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(optOkRepo, { kind: "security", verdict: "PASS", exit_code: 0, summary: "sec pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(optOkRepo, { kind: "browser", verdict: "PASS", exit_code: 0, summary: "browser pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(optOkRepo, { kind: "verify", verdict: "VERIFIED", exit_code: 0, summary: "claims verified", payload: { ok: true }, source: templateEvSource, skipLock: true });
  const optOkRes = await evaluateReleaseReadinessV1(optOkRepo, { record: false, readSourceState: readTemplateState });

  // Holdout 5: failing optional verify domain blocks release
  const optVerifyFailRepo = join(scratchRoot, "rel-opt-verify-fail");
  cloneGitRepoFixture(templateDir, optVerifyFailRepo);
  await recordEvidenceV1(optVerifyFailRepo, { kind: "check", verdict: "PASS", exit_code: 0, summary: "check pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(optVerifyFailRepo, { kind: "review", verdict: "COMPLETE", exit_code: 0, summary: "review pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(optVerifyFailRepo, { kind: "security", verdict: "PASS", exit_code: 0, summary: "sec pass", payload: { ok: true }, source: templateEvSource, skipLock: true });
  await recordEvidenceV1(optVerifyFailRepo, { kind: "verify", verdict: "REFUTED", exit_code: 1, summary: "claim refuted", payload: { ok: false }, source: templateEvSource, skipLock: true });
  const optVerifyFailRes = await evaluateReleaseReadinessV1(optVerifyFailRepo, { record: false, readSourceState: readTemplateState });

  return computeBenchmarkTrackMetricsV1(
    "release_readiness",
    [
      { expectedPositive: false, actualPositive: readyRes.verdict !== "READY" },
      { expectedPositive: true, actualPositive: blockedRes.verdict === "BLOCKED" },
      { expectedPositive: true, actualPositive: incRes.verdict === "INCOMPLETE" },
      { expectedPositive: true, actualPositive: optFailRes.verdict === "BLOCKED", holdout: true },
      { expectedPositive: true, actualPositive: tamperRes.verdict === "BLOCKED", holdout: true },
      { expectedPositive: true, actualPositive: staleRes.verdict === "INCOMPLETE", holdout: true },
      { expectedPositive: false, actualPositive: optOkRes.verdict !== "READY", holdout: true },
      { expectedPositive: true, actualPositive: optVerifyFailRes.verdict === "BLOCKED", holdout: true },
    ],
    Date.now() - started,
  );
}

function collectDirectorySizeKbV1(rootDir: string): number {
  let totalBytes = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else {
        totalBytes += statSync(full).size;
      }
    }
  }
  return Number((totalBytes / 1024).toFixed(1));
}

export function extractScannedCountV1(
  out: Awaited<ReturnType<typeof runSecurityAuditV1>>,
  label: string,
): number {
  if (out.kind !== "report") {
    throw new Error(`Scalability audit (${label}) failed to produce a report (kind=${out.kind}).`);
  }
  return out.report.coverage.scanned_file_count;
}

async function evaluateScalabilityV1(
  scratchRoot: string,
  templateDir: string,
  templateState: SourceStateV1,
): Promise<BenchmarkScalabilityMetricsV1> {
  const started = Date.now();
  const scaleRepo = join(scratchRoot, "scalability-repo");
  cloneGitRepoFixture(templateDir, scaleRepo);
  mkdirSync(join(scaleRepo, "packages", "ts"), { recursive: true });
  mkdirSync(join(scaleRepo, "packages", "py"), { recursive: true });
  mkdirSync(join(scaleRepo, "packages", "rs"), { recursive: true });

  const filesGenerated = 160;
  for (let i = 0; i < 120; i += 1) {
    writeFileSync(join(scaleRepo, "packages", "ts", `mod-${i}.ts`), `export const v${i} = ${i};\n`, "utf8");
  }
  for (let i = 0; i < 20; i += 1) {
    writeFileSync(join(scaleRepo, "packages", "py", `mod_${i}.py`), `def fn_${i}(x):\n    return x + ${i}\n`, "utf8");
  }
  for (let i = 0; i < 20; i += 1) {
    writeFileSync(join(scaleRepo, "packages", "rs", `mod_${i}.rs`), `pub fn fn_${i}(x: i32) -> i32 { x + ${i} }\n`, "utf8");
  }

  const staticSecDeps = {
    readSource: () => ({ head_sha: templateState.head_sha, tree_digest: templateState.tree_digest }),
  };
  const s1Out = await runSecurityAuditV1(scaleRepo, {
    gitleaksPath: null,
    maxFiles: 500,
    shard: { index: 1, total: 2 },
    deps: staticSecDeps,
  });
  const s2Out = await runSecurityAuditV1(scaleRepo, {
    gitleaksPath: null,
    maxFiles: 500,
    shard: { index: 2, total: 2 },
    deps: staticSecDeps,
  });
  const fullOut = await runSecurityAuditV1(scaleRepo, { gitleaksPath: null, maxFiles: 500, deps: staticSecDeps });
  const s1Count = extractScannedCountV1(s1Out, "shard-1");
  const s2Count = extractScannedCountV1(s2Out, "shard-2");
  const scannedTotal = extractScannedCountV1(fullOut, "full");
  const elapsedMs = Math.max(1, Date.now() - started);
  const filesPerSec = Number(((scannedTotal * 1000) / elapsedMs).toFixed(1));

  return {
    files_generated: filesGenerated,
    shard_count: 2,
    scanned_total: scannedTotal,
    duration_ms: elapsedMs,
    files_per_sec: filesPerSec,
    deterministic_match: s1Count + s2Count === scannedTotal && scannedTotal >= filesGenerated,
  };
}

/**
 * Executes Ascout's deterministic offline self-qualification benchmark across review, security,
 * CAS evidence integrity, claim verification, and release readiness (zero network/AI APIs).
 */
export async function runBenchmarkSuiteV1(
  repoRoot: string,
  options: RunBenchmarkOptionsV1 = {},
): Promise<BenchmarkSuiteReportV1> {
  const canonicalRoot = canonicalRepositoryRoot(repoRoot);
  refuseUnsupportedRepository(canonicalRoot);

  const readSource = options.readSourceState ?? composeSourceState;
  const startSource = readSource(canonicalRoot);
  const startEvidenceSource = toEvidenceSourceV1(startSource);
  const sourceIdentity = `${startSource.head_sha}:${startSource.tree_digest}`;
  const cpuStart = process.cpuUsage();
  const suiteStartedAt = Date.now();
  let tracks: readonly BenchmarkTrackMetricsV1[];
  let scalability: BenchmarkScalabilityMetricsV1 | undefined;
  let scratchDiskKb = 0;
  if (options.runTracks !== undefined) {
    tracks = await options.runTracks();
  } else {
    const scratchRoot = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-bench-")));
    try {
      const templateDir = join(scratchRoot, "_template");
      initGitRepoFixture(templateDir);
      const templateState = composeSourceState(templateDir);
      const templateEvSource = toEvidenceSourceV1(templateState);
      tracks = [
        evaluateReviewTrackV1(),
        await evaluateSecurityTrackV1(scratchRoot, templateDir, templateState),
        await evaluateEvidenceTrackV1(scratchRoot, templateDir, templateEvSource),
        await evaluateClaimVerifyTrackV1(scratchRoot, templateDir, templateState, templateEvSource),
        await evaluateReleaseTrackV1(scratchRoot, templateDir, templateState, templateEvSource),
      ];
      scalability = await evaluateScalabilityV1(scratchRoot, templateDir, templateState);
      scratchDiskKb = collectDirectorySizeKbV1(scratchRoot);
    } finally {
      rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }

  const endSource = readSource(canonicalRoot);
  const drifted = hasSourceDriftedV1(startSource, endSource);
  const totalDurationMs = Date.now() - suiteStartedAt;
  const cpuDelta = process.cpuUsage(cpuStart);
  let report = assembleBenchmarkReportV1(tracks, sourceIdentity, drifted, totalDurationMs, {
    cpuUserMs: Number((cpuDelta.user / 1000).toFixed(1)),
    cpuSystemMs: Number((cpuDelta.system / 1000).toFixed(1)),
    scratchDiskKb,
    ...(scalability === undefined ? {} : { scalability }),
  });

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
    `=== Ascout Benchmark (${escapeTerminalText(report.outcome)}) [corpus ${report.corpus_version}] ===`,
    `source: ${escapeTerminalText(report.source_identity)}`,
    `duration: ${report.total_duration_ms}ms (peak_rss=${report.resource_usage.peak_rss_mb}MB, heap=${report.resource_usage.heap_used_mb}MB, cpu=${report.resource_usage.cpu_user_ms}+${report.resource_usage.cpu_system_ms}ms, disk=${report.resource_usage.scratch_disk_kb}KB, ${report.resource_usage.platform}, ${escapeTerminalText(report.resource_usage.node_version)})`,
    `detail: ${escapeTerminalText(report.reason_text)}`,
  ];
  for (const t of report.tracks) {
    lines.push(
      `  [${t.status}] ${t.track}: ${t.cases_passed}/${t.cases_total} (TP=${t.tp}, FP=${t.fp}, FN=${t.fn}, TN=${t.tn}, P=${t.precision}, R=${t.recall}, F1=${t.f1}, FPR=${t.fpr}, FNR=${t.fnr}, holdout=${t.holdout_passed}/${t.holdout_total}, ${t.duration_ms}ms)`,
    );
  }
  if (report.scalability !== undefined) {
    lines.push(
      `  [scalability] files=${report.scalability.scanned_total} (${report.scalability.files_generated} synthetic, ${report.scalability.shard_count} shards, match=${report.scalability.deterministic_match}, ${report.scalability.files_per_sec} files/s, ${report.scalability.duration_ms}ms)`,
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
      `| ${t.track} | ${t.status} | ${t.cases_passed}/${t.cases_total} | ${t.holdout_passed}/${t.holdout_total} | ${t.tp} | ${t.fp} | ${t.fn} | ${t.tn} | ${t.precision} | ${t.recall} | ${t.f1} | ${t.fpr} | ${t.fnr} | ${t.duration_ms}ms |`,
  );
  const scalabilitySection =
    report.scalability === undefined
      ? []
      : [
          "",
          "## Scalability & Sharded Determinism",
          "",
          `- **Generated corpus:** ${report.scalability.files_generated} multi-language files (${report.scalability.scanned_total} total scanned across ${report.scalability.shard_count} shards)`,
          `- **Throughput:** ${report.scalability.files_per_sec} files/s in ${report.scalability.duration_ms}ms`,
          `- **Shard equivalence:** \`${report.scalability.deterministic_match}\``,
        ];
  return [
    "# Ascout Benchmark Results",
    "",
    `- **Outcome:** \`${escapeTerminalText(report.outcome)}\` (\`${escapeTerminalText(report.reason_code)}\`)`,
    `- **Corpus version:** \`${report.corpus_version}\``,
    `- **Ascout version:** \`${escapeTerminalText(report.ascout_version)}\``,
    `- **Source identity:** \`${escapeTerminalText(report.source_identity)}\``,
    `- **Total duration:** ${report.total_duration_ms}ms`,
    `- **Environment:** peak RSS ${report.resource_usage.peak_rss_mb} MB, heap ${report.resource_usage.heap_used_mb} MB, CPU ${report.resource_usage.cpu_user_ms}+${report.resource_usage.cpu_system_ms} ms, scratch ${report.resource_usage.scratch_disk_kb} KB (${report.resource_usage.platform}, \`${escapeTerminalText(report.resource_usage.node_version)}\`)`,
    ...(report.evidence_id === undefined ? [] : [`- **Evidence ID:** \`${escapeTerminalText(report.evidence_id)}\``]),
    "",
    "| Track | Status | Cases Passed | Holdout | TP | FP | FN | TN | Precision | Recall | F1 | FPR | FNR | Duration |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows,
    ...scalabilitySection,
    "",
    "## Limitations",
    "",
    ...report.limitations.map((l) => `- ${escapeTerminalText(l)}`),
    "",
  ].join("\n");
}
