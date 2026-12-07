import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { composeSourceState } from "../src/check.js";
import {
  CLAIM_PREDICATE_KINDS,
  classifyPredicateResultV1,
  loadClaimManifestV1,
  verifyClaimsV1,
  type ClaimInputManifestV1,
} from "../src/assurance/verify/claim-verifier.js";
import { getCasObjectV1 } from "../src/evidence/cas-store.js";
import { recordEvidenceV1, type EvidenceSourceIdentityV1 } from "../src/evidence/manifest.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeGitRepo(prefix = "ascout-pred-"): string {
  const dir = makeTempDir(prefix);
  git(dir, ["init"]);
  git(dir, ["config", "user.name", "Ascout Test"]);
  git(dir, ["config", "user.email", "ascout-test@example.com"]);
  writeFileSync(join(dir, "README.md"), "# repo\n", "utf8");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function toEvSource(s: ReturnType<typeof composeSourceState>): EvidenceSourceIdentityV1 {
  return {
    head_sha: s.head_sha,
    detached: s.detached,
    worktree_tree_digest: s.tree_digest,
    dirty: s.unstaged_changed_count > 0 || s.included_untracked_count > 0,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("claim-verifier extended predicates and bindings", () => {
  it("validates all new manifest fields and rejects malformed inputs cleanly", () => {
    const repo = makeGitRepo("ascout-pred-load-");

    const invalidCases: readonly { readonly payload: unknown; readonly pattern: RegExp }[] = [
      { payload: { version: 1, claims: [{ kind: "feature_implemented", paths: [] }] }, pattern: /1\.\.256 paths/ },
      { payload: { version: 1, claims: [{ kind: "feature_implemented", paths: [123] }] }, pattern: /entries must be strings/ },
      { payload: { version: 1, claims: [{ kind: "feature_implemented", paths: ["../escape.ts"] }] }, pattern: /safe repository-relative/ },
      { payload: { version: 1, claims: [{ kind: "feature_implemented", paths: ["README.md"], require_diff: "yes" }] }, pattern: /require_diff must be a boolean/ },
      { payload: { version: 1, claims: [{ kind: "tests_passed", baseline_evidence_id: "../bad" }] }, pattern: /baseline_evidence_id must be a valid evidence id/ },
      { payload: { version: 1, claims: [{ kind: "regression_resolved" }] }, pattern: /baseline_evidence_id is required/ },
      { payload: { version: 1, claims: [{ kind: "security_vulnerability_fixed", rule_id: "   " }] }, pattern: /rule_id must be a non-empty string/ },
      { payload: { version: 1, claims: [{ kind: "api_endpoint_verified" }] }, pattern: /endpoint must be a non-empty string/ },
      { payload: { version: 1, claims: [{ kind: "installer_verified" }] }, pattern: /artifact_path must be a contained file path/ },
      { payload: { version: 1, claims: [{ kind: "installer_verified", artifact_path: "../bad.msi" }] }, pattern: /safe repository-relative/ },
      { payload: { version: 1, claims: [{ kind: "installer_verified", artifact_path: "README.md", expected_sha256: "not-hex" }] }, pattern: /64-character hex digest/ },
      { payload: { version: 1, claims: [{ kind: "artifact_matches_manifest", artifact_path: "README.md" }] }, pattern: /requires expected_sha256 or evidence_id/ },
      { payload: { version: 1, claims: [{ kind: "build_succeeded", task: "" }] }, pattern: /task must be a non-empty string/ },
      { payload: { version: 1, claims: [{ kind: "browser_verified", journey_id: 9 }] }, pattern: /journey_id must be a non-empty string/ },
      { payload: { version: 1, claims: [{ kind: "api_endpoint_verified", endpoint: "/health", expected_status: 0 }] }, pattern: /expected_status must be a positive integer/ },
      { payload: { version: 1, claims: [{ kind: "tests_passed", expected_node_major: 22.5 }] }, pattern: /expected_node_major must be a positive integer/ },
      { payload: { version: 1, claims: [{ kind: "regression_resolved", baseline_evidence_id: "ev-20260101-aaaaaa", domain: "lint" }] }, pattern: /domain must be one of/ },
      { payload: { version: 1, claims: [{ kind: "tests_passed", expected_platform: "freebsd" }] }, pattern: /expected_platform must be one of/ },
    ];

    for (let i = 0; i < invalidCases.length; i += 1) {
      const rel = `bad-${i}.json`;
      writeFileSync(join(repo, rel), JSON.stringify(invalidCases[i]!.payload), "utf8");
      const loaded = loadClaimManifestV1(repo, rel);
      expect(loaded.kind).toBe("error");
      if (loaded.kind === "error") {
        expect(loaded.message).toMatch(invalidCases[i]!.pattern);
      }
    }

    const digest = sha256("# repo\n");
    const fullManifest = {
      version: 1,
      agent: "claude-code",
      claims: [
        {
          id: "full-feature",
          kind: "feature_implemented",
          statement: "Feature added",
          paths: ["README.md"],
          exact: false,
          require_diff: false,
          evidence_id: "ev-20260101-aaaaaa",
          baseline_evidence_id: "ev-20260101-bbbbbb",
          task: "build",
          rule_id: "SEC001",
          path: "README.md",
          journey_id: "login",
          command: "node app.js",
          endpoint: "/api/health",
          expected_status: 200,
          artifact_path: "README.md",
          expected_sha256: digest.toUpperCase(),
          artifact_role: "installer",
          domain: "runtime",
          expected_head_sha: git(repo, ["rev-parse", "HEAD"]),
          expected_platform: process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux",
          expected_node_major: Number(process.versions.node.split(".")[0]),
        },
        {
          kind: "evidence_recorded",
          kinds: ["check"],
        },
        {
          kind: "git_commit_verified",
          paths: ["README.md"],
        },
        {
          kind: "tests_passed",
        },
      ],
    };
    writeFileSync(join(repo, "good.json"), JSON.stringify(fullManifest), "utf8");
    const loadedOk = loadClaimManifestV1(repo, "good.json");
    expect(loadedOk.kind).toBe("ok");
    if (loadedOk.kind === "ok") {
      expect(loadedOk.manifest.claims[0]!.expected_sha256).toBe(digest);
      expect(loadedOk.manifest.claims[0]!.domain).toBe("runtime");
    }
    expect(CLAIM_PREDICATE_KINDS.length).toBe(24);
  }, 120_000);

  it("enforces verifyClaimsV1 input guards plus revision/environment bindings and narrowed tests/browser", async () => {
    const repo = makeGitRepo("ascout-pred-bind-");
    const s = composeSourceState(repo);
    const evSrc = toEvSource(s);
    const readSourceState = () => s;
    const head = s.head_sha;
    const nodeMajor = Number(process.versions.node.split(".")[0]);
    const wrongPlatform = process.platform === "win32" ? "linux" : "win32";

    const invalidDirect: ClaimInputManifestV1[] = [
      { version: 1, claims: [{ kind: "api_endpoint_verified", endpoint: "  " }] },
      { version: 1, claims: [{ kind: "security_vulnerability_fixed", rule_id: "" }] },
      { version: 1, claims: [{ kind: "feature_implemented", paths: [] }] },
      { version: 1, claims: [{ kind: "installer_verified" }] },
      { version: 1, claims: [{ kind: "artifact_matches_manifest", artifact_path: "README.md" }] },
      { version: 1, claims: [{ kind: "regression_resolved", baseline_evidence_id: "../bad" }] },
    ];
    for (const m of invalidDirect) {
      await expect(verifyClaimsV1(repo, "claims.json", m, { readSourceState })).rejects.toThrow();
    }

    // Record check evidence containing only typecheck -> narrows out tests_passed, proves default build_succeeded
    await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "typecheck only",
      payload: { tasks: [{ task_id: "typecheck", status: "pass" }] },
      source: evSrc,
    });

    // Latest check evidence is bound[0] -> typecheck-only is bound[1], so tests_passed with explicit typecheck id fails narrow check
    const typecheckOnly = await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "typecheck only explicit",
      payload: { tasks: [{ task_id: "typecheck", status: "pass" }] },
      source: evSrc,
    });
    const browserPass = await recordEvidenceV1(repo, {
      kind: "browser",
      verdict: "PASS",
      exit_code: 0,
      summary: "browser journeys",
      payload: {
        journeys: [
          { id: "checkout", passed: true },
          { id: "signup", ok: true },
          { id: "billing", status: "PASS" },
          { id: "broken", status: "FAIL" },
        ],
      },
      source: evSrc,
    });

    const report = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [
        { id: "bad-head", kind: "tests_passed", expected_head_sha: "0".repeat(40) },
        { id: "bad-plat", kind: "tests_passed", expected_platform: wrongPlatform },
        { id: "bad-node", kind: "tests_passed", expected_node_major: nodeMajor + 10 },
        {
          id: "narrow-test",
          kind: "tests_passed",
          evidence_id: typecheckOnly.evidence_id,
          expected_head_sha: head.toUpperCase(),
          expected_platform: process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux",
          expected_node_major: nodeMajor,
        },
        { id: "missing-journey", kind: "browser_verified", journey_id: "broken" },
        { id: "ok-journey-1", kind: "browser_verified", journey_id: "checkout", evidence_id: browserPass.evidence_id },
        { id: "ok-journey-2", kind: "browser_verified", journey_id: "signup", evidence_id: browserPass.evidence_id },
        { id: "ok-journey-3", kind: "browser_verified", journey_id: "billing", evidence_id: browserPass.evidence_id },
      ],
    }, { readSourceState });

    expect(report.environment).toEqual({
      platform: process.platform,
      arch: process.arch,
      node_version: process.version,
    });
    const byId = new Map(report.predicates.map((p) => [p.id, p]));
    expect(byId.get("bad-head")?.reason_code).toBe("REVISION_MISMATCH");
    expect(byId.get("bad-plat")?.reason_code).toBe("ENVIRONMENT_MISMATCH");
    expect(byId.get("bad-node")?.reason_code).toBe("ENVIRONMENT_MISMATCH");
    expect(byId.get("narrow-test")?.reason_code).toBe("NARROW_EVIDENCE_NO_TEST_TASK");
    expect(byId.get("missing-journey")?.reason_code).toBe("UNRELATED_JOURNEY_EVIDENCE");
    expect(byId.get("ok-journey-1")?.status).toBe("VERIFIED");
    expect(byId.get("ok-journey-2")?.status).toBe("VERIFIED");
    expect(byId.get("ok-journey-3")?.status).toBe("VERIFIED");

    // Check nested check.tasks plus readCasObject failure and invalid JSON paths
    const nestedEv = await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "nested pass",
      payload: { check: { tasks: [{ task_id: "vitest", status: "PASS" }] } },
      source: evSrc,
    });
    const nestedReport = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [{ id: "nested-test", kind: "tests_passed", evidence_id: nestedEv.evidence_id }],
    }, { readSourceState });
    expect(nestedReport.predicates[0]!.status).toBe("VERIFIED");

    const unreadableCas = await verifyClaimsV1(
      repo,
      "claims.json",
      {
        version: 1,
        claims: [
          { id: "unreadable-test", kind: "tests_passed", evidence_id: typecheckOnly.evidence_id },
          { id: "unreadable-browser", kind: "browser_verified", journey_id: "checkout", evidence_id: browserPass.evidence_id },
        ],
      },
      { readSourceState, readCasObject: () => ({ ok: false, reason: "corrupt" }) as ReturnType<typeof getCasObjectV1> },
    );
    expect(unreadableCas.predicates[0]!.status).toBe("VERIFIED");
    expect(unreadableCas.predicates[1]!.reason_code).toBe("UNRELATED_JOURNEY_EVIDENCE");

    const badJsonCas = await verifyClaimsV1(
      repo,
      "claims.json",
      {
        version: 1,
        claims: [{ id: "bad-json-browser", kind: "browser_verified", journey_id: "checkout", evidence_id: browserPass.evidence_id }],
      },
      {
        readSourceState,
        readCasObject: () => ({ ok: true, sha256: "a".repeat(64), bytes: Buffer.from("{bad-json", "utf8") }) as ReturnType<typeof getCasObjectV1>,
      },
    );
    expect(badJsonCas.predicates[0]!.reason_code).toBe("UNRELATED_JOURNEY_EVIDENCE");

    const noTaskCheck = await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "no tasks array",
      payload: { ok: true },
      source: evSrc,
    });
    const noTaskBuild = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [{ id: "no-tasks-build", kind: "build_succeeded", evidence_id: noTaskCheck.evidence_id }],
    }, { readSourceState });
    expect(noTaskBuild.predicates[0]!.reason_code).toBe("NARROW_EVIDENCE_CANNOT_PROVE_BUILD");

    let calls = 0;
    const drifted = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [{ id: "drift-test", kind: "tests_passed" }],
    }, {
      readSourceState: () => {
        calls += 1;
        return calls === 1 ? s : { ...s, head_sha: "f".repeat(40) };
      },
    });
    expect(drifted.source_drifted).toBe(true);
    expect(drifted.verdict).toBe("INCOMPLETE");
  }, 120_000);

  it("evaluates build_succeeded, feature_implemented, desktop_app_launched, and api_endpoint_verified", async () => {
    const repo = makeGitRepo("ascout-pred-runtime-");
    const s1 = composeSourceState(repo);
    const evSrc1 = toEvSource(s1);

    const secretLeak = ["Bearer ", "secret_", "A09Claim_987654"].join("");
    // 1. Before recording anything -> NOT_VERIFIED & sanitized detail paths
    const emptyReport = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [
        { id: "b-miss", kind: "build_succeeded" },
        { id: "t-miss", kind: "tests_passed" },
        { id: "ev-miss", kind: "evidence_recorded", kinds: ["check"] },
        { id: "br-miss", kind: "browser_verified" },
        { id: "api-miss", kind: "api_endpoint_verified", endpoint: "/health" },
        { id: "desk-miss", kind: "desktop_app_launched", command: "ascout.exe" },
        { id: "feat-miss-file", kind: "feature_implemented", paths: [`missing-${secretLeak}\x1b[31m.ts`] },
        { id: "feat-miss-diff", kind: "feature_implemented", paths: ["README.md"], require_diff: true },
        { id: "feat-no-beh", kind: "feature_implemented", paths: ["README.md"] },
      ],
    }, { readSourceState: () => s1 });
    const emptyMap = new Map(emptyReport.predicates.map((p) => [p.id, p]));
    expect(emptyMap.get("b-miss")?.status).toBe("NOT_VERIFIED");
    expect(emptyMap.get("t-miss")?.status).toBe("NOT_VERIFIED");
    expect(emptyMap.get("ev-miss")?.status).toBe("NOT_VERIFIED");
    expect(emptyMap.get("br-miss")?.status).toBe("NOT_VERIFIED");
    expect(emptyMap.get("api-miss")?.status).toBe("NOT_VERIFIED");
    expect(emptyMap.get("desk-miss")?.status).toBe("NOT_VERIFIED");
    expect(emptyMap.get("feat-miss-file")?.reason_code).toBe("FEATURE_PATH_MISSING");
    expect(emptyMap.get("feat-miss-file")?.detail).not.toContain(secretLeak);
    expect(emptyMap.get("feat-miss-file")?.detail).not.toContain("\x1b");
    expect(emptyMap.get("feat-miss-diff")?.reason_code).toBe("FEATURE_PATH_MISSING");
    expect(emptyMap.get("feat-no-beh")?.reason_code).toBe("BEHAVIORAL_EVIDENCE_REQUIRED");

    // Modify feature file so require_diff passes
    writeFileSync(join(repo, "feature.ts"), "export const ok = true;\n", "utf8");
    const s2 = composeSourceState(repo);
    const evSrc2 = toEvSource(s2);

    const checkNoBuild = await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "non-build tasks",
      payload: {
        tasks: [
          { task_id: 123, status: "pass" },
          { task_id: "build", status: "fail" },
          { task_id: "lint", status: "pass" },
        ],
      },
      source: evSrc2,
    });
    const checkWithBuild = await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "build passed",
      payload: {
        tasks: [
          { task_id: "build", status: "pass" },
          { task_id: "cargo-build", status: "PASS" },
        ],
      },
      source: evSrc2,
    });
    const runtimeCmdStr = await recordEvidenceV1(repo, {
      kind: "runtime",
      verdict: "PASS",
      exit_code: 0,
      summary: "desktop cmd + probes",
      payload: {
        command: "dist/desktop-app --headless",
        probes: [{ endpoint: "/v1/health", ok: true, status: 200 }],
      },
      source: evSrc2,
    });
    const runtimeArgv = await recordEvidenceV1(repo, {
      kind: "runtime",
      verdict: "PASS",
      exit_code: 0,
      summary: "desktop argv + readiness",
      payload: {
        argv: ["node", "server.js"],
        readiness: [
          { url: "http://127.0.0.1/status", passed: true, status_code: 204 },
          { url: "http://127.0.0.1/simple", status: "PASS" },
        ],
      },
      source: evSrc2,
    });

    const evalReport = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [
        { id: "b-narrow", kind: "build_succeeded", evidence_id: checkNoBuild.evidence_id },
        { id: "b-default", kind: "build_succeeded", evidence_id: checkWithBuild.evidence_id },
        { id: "b-custom", kind: "build_succeeded", evidence_id: checkWithBuild.evidence_id, task: "cargo-build" },
        { id: "feat-ok", kind: "feature_implemented", paths: ["feature.ts"], require_diff: true, evidence_id: checkWithBuild.evidence_id },
        { id: "desk-ok-str", kind: "desktop_app_launched", command: "desktop-app", evidence_id: runtimeCmdStr.evidence_id },
        { id: "desk-ok-argv", kind: "desktop_app_launched", command: "server.js", evidence_id: runtimeArgv.evidence_id },
        { id: "desk-ok-nocmd", kind: "desktop_app_launched", evidence_id: runtimeArgv.evidence_id },
        { id: "desk-mismatch", kind: "desktop_app_launched", command: "other.exe", evidence_id: runtimeArgv.evidence_id },
        { id: "api-ok-probe", kind: "api_endpoint_verified", endpoint: "/v1/health", expected_status: 200, evidence_id: runtimeCmdStr.evidence_id },
        { id: "api-ok-ready", kind: "api_endpoint_verified", endpoint: "/status", expected_status: 204, evidence_id: runtimeArgv.evidence_id },
        { id: "api-ok-pass", kind: "api_endpoint_verified", endpoint: "/simple", evidence_id: runtimeArgv.evidence_id },
        { id: "api-bad-ep", kind: "api_endpoint_verified", endpoint: "/missing", evidence_id: runtimeCmdStr.evidence_id },
        { id: "api-bad-status", kind: "api_endpoint_verified", endpoint: "/v1/health", expected_status: 503, evidence_id: runtimeCmdStr.evidence_id },
      ],
    }, { readSourceState: () => s2 });
    const evalMap = new Map(evalReport.predicates.map((p) => [p.id, p]));
    expect(evalMap.get("b-narrow")?.reason_code).toBe("NARROW_EVIDENCE_CANNOT_PROVE_BUILD");
    expect(evalMap.get("b-default")?.status).toBe("VERIFIED");
    expect(evalMap.get("b-custom")?.status).toBe("VERIFIED");
    expect(evalMap.get("feat-ok")?.status).toBe("VERIFIED");
    expect(evalMap.get("feat-ok")?.supporting_evidence_refs.length).toBe(2);
    expect(evalMap.get("desk-ok-str")?.status).toBe("VERIFIED");
    expect(evalMap.get("desk-ok-argv")?.status).toBe("VERIFIED");
    expect(evalMap.get("desk-ok-nocmd")?.status).toBe("VERIFIED");
    expect(evalMap.get("desk-mismatch")?.reason_code).toBe("UNRELATED_COMMAND_EVIDENCE");
    expect(evalMap.get("api-ok-probe")?.status).toBe("VERIFIED");
    expect(evalMap.get("api-ok-ready")?.status).toBe("VERIFIED");
    expect(evalMap.get("api-ok-pass")?.status).toBe("VERIFIED");
    expect(evalMap.get("api-bad-ep")?.reason_code).toBe("ENDPOINT_NOT_PROBED");
    expect(evalMap.get("api-bad-status")?.reason_code).toBe("ENDPOINT_NOT_PROBED");

    // Non-record and empty-object payloads for desktop_app_launched & api_endpoint_verified
    const badPayloadRuntime = await recordEvidenceV1(repo, {
      kind: "runtime",
      verdict: "PASS",
      exit_code: 0,
      summary: "scalar payload",
      payload: "not-an-object",
      source: evSrc2,
    });
    const emptyObjRuntime = await recordEvidenceV1(repo, {
      kind: "runtime",
      verdict: "PASS",
      exit_code: 0,
      summary: "empty object payload + anonymous probe",
      payload: { ok: true, probes: [{ ok: true, status: 200 }] },
      source: evSrc2,
    });
    const noProbesRuntime = await recordEvidenceV1(repo, {
      kind: "runtime",
      verdict: "PASS",
      exit_code: 0,
      summary: "no probes or readiness",
      payload: { ok: true },
      source: evSrc2,
    });
    const nonRecReport = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [
        { id: "desk-nonrec", kind: "desktop_app_launched", command: "x", evidence_id: badPayloadRuntime.evidence_id },
        { id: "desk-noarg", kind: "desktop_app_launched", command: "x", evidence_id: emptyObjRuntime.evidence_id },
        { id: "api-nonrec", kind: "api_endpoint_verified", endpoint: "/health", evidence_id: badPayloadRuntime.evidence_id },
        { id: "api-noprobe", kind: "api_endpoint_verified", endpoint: "/health", evidence_id: noProbesRuntime.evidence_id },
        { id: "api-anon", kind: "api_endpoint_verified", endpoint: "/health", evidence_id: emptyObjRuntime.evidence_id },
      ],
    }, { readSourceState: () => s2 });
    expect(nonRecReport.predicates[0]!.reason_code).toBe("UNRELATED_COMMAND_EVIDENCE");
    expect(nonRecReport.predicates[1]!.reason_code).toBe("UNRELATED_COMMAND_EVIDENCE");
    expect(nonRecReport.predicates[2]!.reason_code).toBe("ENDPOINT_NOT_PROBED");
    expect(nonRecReport.predicates[3]!.reason_code).toBe("ENDPOINT_NOT_PROBED");
    expect(nonRecReport.predicates[4]!.reason_code).toBe("ENDPOINT_NOT_PROBED");

    // Feature path with failed behavioral check -> forwards REFUTED from evaluateManifestBackedPredicate
    const failTest = await recordEvidenceV1(repo, {
      kind: "test",
      verdict: "FAIL",
      exit_code: 1,
      summary: "test fail",
      payload: { ok: false },
      source: evSrc2,
    });
    const featRefuted = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [{ id: "feat-fail", kind: "feature_implemented", paths: ["feature.ts"], evidence_id: failTest.evidence_id }],
    }, { readSourceState: () => s2 });
    expect(featRefuted.predicates[0]!.status).toBe("REFUTED");
  }, 120_000);

  it("evaluates security_vulnerability_fixed across missing, stale, present, invalid baseline, and resolved", async () => {
    const repo = makeGitRepo("ascout-pred-secfix-");
    const s1 = composeSourceState(repo);
    const evSrc1 = toEvSource(s1);

    // Missing security evidence
    const noSec = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [{ id: "sec-none", kind: "security_vulnerability_fixed", rule_id: "SEC001" }],
    }, { readSourceState: () => s1 });
    expect(noSec.predicates[0]!.status).toBe("NOT_VERIFIED");

    // Record baseline finding on commit 1
    const baseSec = await recordEvidenceV1(repo, {
      kind: "security",
      verdict: "FAIL",
      exit_code: 1,
      summary: "vuln present",
      payload: { findings: [{ rule_id: "SEC001", path: "src/a.ts" }] },
      source: evSrc1,
    });
    const baseCleanSec = await recordEvidenceV1(repo, {
      kind: "security",
      verdict: "PASS",
      exit_code: 0,
      summary: "clean on baseline",
      payload: { findings: [] },
      source: evSrc1,
    });
    const baseCheck = await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "non-sec",
      payload: { ok: true },
      source: evSrc1,
    });

    // Advance commit so baseline becomes historical
    writeFileSync(join(repo, "src.ts"), "export const fixed = 1;\n", "utf8");
    git(repo, ["add", "src.ts"]);
    git(repo, ["commit", "-m", "fix sec001"]);
    const s2 = composeSourceState(repo);
    const evSrc2 = toEvSource(s2);

    // Stale evidence on current commit (only commit 1 manifests exist)
    const staleSec = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [{ id: "sec-stale", kind: "security_vulnerability_fixed", rule_id: "SEC001" }],
    }, { readSourceState: () => s2 });
    expect(staleSec.predicates[0]!.reason_code).toBe("STALE_EVIDENCE");

    // Current commit still reports finding -> REFUTED
    const stillBadSec = await recordEvidenceV1(repo, {
      kind: "security",
      verdict: "FAIL",
      exit_code: 1,
      summary: "still vulnerable",
      payload: { findings: [{ rule_id: "SEC001", path: "src/a.ts" }] },
      source: evSrc2,
    });
    // Current commit is clean
    const nowCleanSec = await recordEvidenceV1(repo, {
      kind: "security",
      verdict: "PASS",
      exit_code: 0,
      summary: "clean",
      payload: { findings: [] },
      source: evSrc2,
    });
    const nowNoArrSec = await recordEvidenceV1(repo, {
      kind: "security",
      verdict: "PASS",
      exit_code: 0,
      summary: "clean scalar findings",
      payload: { ok: true },
      source: evSrc2,
    });

    const secReport = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [
        { id: "still-bad", kind: "security_vulnerability_fixed", rule_id: "SEC001", path: "src/a.ts", evidence_id: stillBadSec.evidence_id },
        { id: "no-base", kind: "security_vulnerability_fixed", rule_id: "SEC001", evidence_id: nowCleanSec.evidence_id },
        { id: "base-missing", kind: "security_vulnerability_fixed", rule_id: "SEC001", evidence_id: nowCleanSec.evidence_id, baseline_evidence_id: "ev-20260101-ffffff" },
        { id: "base-nonsec", kind: "security_vulnerability_fixed", rule_id: "SEC001", evidence_id: nowCleanSec.evidence_id, baseline_evidence_id: baseCheck.evidence_id },
        { id: "base-nofind", kind: "security_vulnerability_fixed", rule_id: "SEC001", evidence_id: nowCleanSec.evidence_id, baseline_evidence_id: baseCleanSec.evidence_id },
        { id: "resolved-path", kind: "security_vulnerability_fixed", rule_id: "SEC001", path: "src/a.ts", evidence_id: nowCleanSec.evidence_id, baseline_evidence_id: baseSec.evidence_id },
        { id: "resolved-noarr", kind: "security_vulnerability_fixed", rule_id: "SEC001", evidence_id: nowNoArrSec.evidence_id, baseline_evidence_id: baseSec.evidence_id },
        { id: "resolved-nonmask", kind: "security_vulnerability_fixed", rule_id: "SEC001", baseline_evidence_id: baseSec.evidence_id },
      ],
    }, { readSourceState: () => s2 });
    const secMap = new Map(secReport.predicates.map((p) => [p.id, p]));
    expect(secMap.get("still-bad")?.reason_code).toBe("VULNERABILITY_STILL_PRESENT");
    expect(secMap.get("still-bad")?.status).toBe("REFUTED");
    expect(secMap.get("no-base")?.reason_code).toBe("BASELINE_EVIDENCE_REQUIRED");
    expect(secMap.get("base-missing")?.reason_code).toBe("BASELINE_EVIDENCE_INVALID");
    expect(secMap.get("base-nonsec")?.reason_code).toBe("BASELINE_EVIDENCE_INVALID");
    expect(secMap.get("base-nofind")?.reason_code).toBe("BASELINE_EVIDENCE_INVALID");
    expect(secMap.get("resolved-path")?.reason_code).toBe("DETERMINISTIC_RULE_FINDING_RESOLVED");
    expect(secMap.get("resolved-noarr")?.reason_code).toBe("INVALID_SECURITY_PAYLOAD");
    expect(secMap.get("resolved-nonmask")?.reason_code).toBe("VULNERABILITY_STILL_PRESENT");
    expect(secMap.get("resolved-nonmask")?.status).toBe("REFUTED");

    // Advance commit -> clean security state proves resolved without explicit evidence_id + baseline without findings array fails closed
    writeFileSync(join(repo, "src2.ts"), "export const fixed2 = 2;\n", "utf8");
    git(repo, ["add", "src2.ts"]);
    git(repo, ["commit", "-m", "clean scan state"]);
    const s3 = composeSourceState(repo);
    const evSrc3 = toEvSource(s3);
    const clean3 = await recordEvidenceV1(repo, {
      kind: "security",
      verdict: "PASS",
      exit_code: 0,
      summary: "clean commit 3",
      payload: { findings: [] },
      source: evSrc3,
    });
    const clean3b = await recordEvidenceV1(repo, {
      kind: "security",
      verdict: "PASS",
      exit_code: 0,
      summary: "clean commit 3b",
      payload: { findings: [] },
      source: evSrc3,
    });
    const cleanReport = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [
        { id: "base-noarr", kind: "security_vulnerability_fixed", rule_id: "SEC001", baseline_evidence_id: nowNoArrSec.evidence_id },
        { id: "resolved-clean-any", kind: "security_vulnerability_fixed", rule_id: "SEC001", baseline_evidence_id: baseSec.evidence_id },
      ],
    }, { readSourceState: () => s3 });
    expect(cleanReport.predicates[0]!.reason_code).toBe("BASELINE_EVIDENCE_INVALID");
    expect(cleanReport.predicates[1]!.status).toBe("VERIFIED");

    // Mutate manifest hash directly (hits untrustedSec !== undefined before storeTampered), then also add corrupt.json (hits storeTampered fallback)
    const c3Path = join(repo, ".ascout", "evidence", `${clean3.evidence_id}.json`);
    const c3Parsed = JSON.parse(readFileSync(c3Path, "utf8")) as { manifest_sha256: string };
    writeFileSync(
      c3Path,
      JSON.stringify({ ...c3Parsed, manifest_sha256: c3Parsed.manifest_sha256 === "0".repeat(64) ? "f".repeat(64) : "0".repeat(64) }),
      "utf8",
    );
    const directTamper = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [{ id: "tamp-direct", kind: "security_vulnerability_fixed", rule_id: "SEC001", evidence_id: clean3.evidence_id, baseline_evidence_id: baseSec.evidence_id }],
    }, { readSourceState: () => s3 });
    expect(directTamper.predicates[0]!.reason_code).toBe("TAMPERED_EVIDENCE");

    // Tampered store cases for security_vulnerability_fixed
    writeFileSync(join(repo, ".ascout", "evidence", "corrupt.json"), "{broken", "utf8");
    const tamperedSec = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [
        { id: "tamp-missing-id", kind: "security_vulnerability_fixed", rule_id: "SEC001", evidence_id: "ev-20260101-eeeeee" },
        { id: "tamp-cur", kind: "security_vulnerability_fixed", rule_id: "SEC001", evidence_id: clean3b.evidence_id, baseline_evidence_id: baseSec.evidence_id },
      ],
    }, { readSourceState: () => s3 });
    expect(tamperedSec.predicates[0]!.reason_code).toBe("EVIDENCE_STORE_TAMPERED");
    expect(tamperedSec.predicates[1]!.reason_code).toBe("TAMPERED_EVIDENCE");
  }, 120_000);

  it("evaluates installer_verified, artifact_matches_manifest, and regression_resolved", async () => {
    const repo = makeGitRepo("ascout-pred-artreg-");
    mkdirSync(join(repo, "subdir"), { recursive: true });
    const binBytes = Buffer.from("installer-binary-v1\n", "utf8");
    const binPath = join(repo, "setup.bin");
    writeFileSync(binPath, binBytes);
    const binSha = sha256(binBytes);
    const s1 = composeSourceState(repo);
    const evSrc1 = toEvSource(s1);

    // Record historical baseline test failure on commit 1, plus passing test on commit 1
    const baseFailTest = await recordEvidenceV1(repo, {
      kind: "test",
      verdict: "FAIL",
      exit_code: 1,
      summary: "regression failing",
      payload: { ok: false },
      source: evSrc1,
    });
    const basePassTest = await recordEvidenceV1(repo, {
      kind: "test",
      verdict: "PASS",
      exit_code: 0,
      summary: "baseline pass",
      payload: { ok: true },
      source: evSrc1,
    });
    const baseFailSec = await recordEvidenceV1(repo, {
      kind: "security",
      verdict: "FAIL",
      exit_code: 1,
      summary: "heuristic sec failure",
      payload: { findings: [] },
      source: evSrc1,
    });

    // Artifact manifest with & without artifacts
    const evWithArt = await recordEvidenceV1(repo, {
      kind: "runtime",
      verdict: "PASS",
      exit_code: 0,
      summary: "installer tested",
      payload: { ok: true },
      artifacts: [{ role: "installer-log", media_type: "application/octet-stream", content: binBytes }],
      source: evSrc1,
    });
    const evMismatchArt = await recordEvidenceV1(repo, {
      kind: "runtime",
      verdict: "PASS",
      exit_code: 0,
      summary: "mismatching artifact hash",
      payload: { ok: true },
      artifacts: [{ role: "installer-log", media_type: "application/octet-stream", content: Buffer.from("other-binary") }],
      source: evSrc1,
    });
    const evNoArt = await recordEvidenceV1(repo, {
      kind: "test",
      verdict: "PASS",
      exit_code: 0,
      summary: "no artifact entry",
      payload: { ok: true },
      source: evSrc1,
    });

    // Check same-source-state baseline + clean/refuted/missing artifact cases before committing
    const sameStateReport = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [
        { id: "inst-miss", kind: "installer_verified", artifact_path: "nope.bin" },
        { id: "inst-dir", kind: "installer_verified", artifact_path: "subdir" },
        { id: "inst-badsha", kind: "installer_verified", artifact_path: "setup.bin", expected_sha256: "a".repeat(64) },
        { id: "inst-ok", kind: "installer_verified", artifact_path: "setup.bin", expected_sha256: binSha, evidence_id: evWithArt.evidence_id },
        { id: "art-sha-ok", kind: "artifact_matches_manifest", artifact_path: "setup.bin", expected_sha256: binSha },
        { id: "art-miss-ev", kind: "artifact_matches_manifest", artifact_path: "setup.bin", evidence_id: "ev-20260101-dddddd" },
        { id: "art-norole", kind: "artifact_matches_manifest", artifact_path: "setup.bin", evidence_id: evWithArt.evidence_id, artifact_role: "wrong" },
        { id: "art-empty", kind: "artifact_matches_manifest", artifact_path: "setup.bin", evidence_id: evNoArt.evidence_id },
        { id: "art-mismatch", kind: "artifact_matches_manifest", artifact_path: "setup.bin", evidence_id: evMismatchArt.evidence_id },
        { id: "art-ok-default", kind: "artifact_matches_manifest", artifact_path: "setup.bin", evidence_id: evWithArt.evidence_id },
        { id: "art-ok-role", kind: "artifact_matches_manifest", artifact_path: "setup.bin", evidence_id: evWithArt.evidence_id, artifact_role: "installer-log" },
        { id: "reg-miss-base", kind: "regression_resolved", baseline_evidence_id: "ev-20260101-cccccc" },
        { id: "reg-not-fail", kind: "regression_resolved", baseline_evidence_id: basePassTest.evidence_id },
        { id: "reg-same-src", kind: "regression_resolved", baseline_evidence_id: baseFailTest.evidence_id },
      ],
    }, { readSourceState: () => s1 });
    const rMap1 = new Map(sameStateReport.predicates.map((p) => [p.id, p]));
    expect(rMap1.get("inst-miss")?.reason_code).toBe("ARTIFACT_MISSING");
    expect(rMap1.get("inst-dir")?.reason_code).toBe("ARTIFACT_MISSING");
    expect(rMap1.get("inst-badsha")?.reason_code).toBe("ARTIFACT_DIGEST_MISMATCH");
    expect(rMap1.get("inst-ok")?.status).toBe("VERIFIED");
    expect(rMap1.get("art-sha-ok")?.status).toBe("VERIFIED");
    expect(rMap1.get("art-miss-ev")?.status).toBe("NOT_VERIFIED");
    expect(rMap1.get("art-norole")?.reason_code).toBe("ARTIFACT_ROLE_NOT_IN_MANIFEST");
    expect(rMap1.get("art-empty")?.reason_code).toBe("ARTIFACT_ROLE_NOT_IN_MANIFEST");
    expect(rMap1.get("art-mismatch")?.reason_code).toBe("ARTIFACT_DIGEST_MISMATCH");
    expect(rMap1.get("art-ok-default")?.status).toBe("VERIFIED");
    expect(rMap1.get("art-ok-role")?.status).toBe("VERIFIED");
    expect(rMap1.get("reg-miss-base")?.reason_code).toBe("BASELINE_EVIDENCE_NOT_FOUND");
    expect(rMap1.get("reg-not-fail")?.reason_code).toBe("BASELINE_NOT_A_FAILURE");
    expect(rMap1.get("reg-same-src")?.reason_code).toBe("BASELINE_SAME_SOURCE_STATE");

    // Advance commit -> record passing test & failing check on new commit
    writeFileSync(join(repo, "fixed.ts"), "export const v = 2;\n", "utf8");
    git(repo, ["add", "fixed.ts"]);
    git(repo, ["commit", "-m", "fix regression"]);
    const s2 = composeSourceState(repo);
    const evSrc2 = toEvSource(s2);

    const curPassTest = await recordEvidenceV1(repo, {
      kind: "test",
      verdict: "PASS",
      exit_code: 0,
      summary: "regression fixed",
      payload: { ok: true },
      source: evSrc2,
    });
    const curFailCheck = await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "FAIL",
      exit_code: 1,
      summary: "check still failing",
      payload: { ok: false },
      source: evSrc2,
    });

    const regResolved = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [
        { id: "reg-bad-domain", kind: "regression_resolved", baseline_evidence_id: baseFailSec.evidence_id },
        { id: "reg-fail-domain", kind: "regression_resolved", baseline_evidence_id: baseFailTest.evidence_id, domain: "check", evidence_id: curFailCheck.evidence_id },
        { id: "reg-pass-default", kind: "regression_resolved", baseline_evidence_id: baseFailTest.evidence_id, evidence_id: curPassTest.evidence_id },
      ],
    }, { readSourceState: () => s2 });
    expect(regResolved.predicates[0]!.reason_code).toBe("INVALID_BASELINE_DOMAIN");
    expect(regResolved.predicates[1]!.status).toBe("REFUTED");
    expect(regResolved.predicates[2]!.status).toBe("VERIFIED");
    expect(regResolved.predicates[2]!.supporting_evidence_refs).toEqual([baseFailTest.evidence_id, curPassTest.evidence_id]);

    // Tampered store cases for artifact_matches_manifest & regression_resolved
    writeFileSync(join(repo, ".ascout", "evidence", "corrupt.json"), "{tampered", "utf8");
    const tamperedRes = await verifyClaimsV1(repo, "claims.json", {
      version: 1,
      claims: [
        { id: "art-tamp-miss", kind: "artifact_matches_manifest", artifact_path: "setup.bin", evidence_id: "ev-20260101-999999" },
        { id: "art-tamp-ev", kind: "artifact_matches_manifest", artifact_path: "setup.bin", evidence_id: evWithArt.evidence_id },
        { id: "reg-tamp-miss", kind: "regression_resolved", baseline_evidence_id: "ev-20260101-888888" },
        { id: "reg-tamp-base", kind: "regression_resolved", baseline_evidence_id: baseFailTest.evidence_id },
      ],
    }, { readSourceState: () => s2 });
    expect(tamperedRes.predicates[0]!.reason_code).toBe("EVIDENCE_STORE_TAMPERED");
    expect(tamperedRes.predicates[1]!.reason_code).toBe("TAMPERED_EVIDENCE");
    expect(tamperedRes.predicates[2]!.reason_code).toBe("EVIDENCE_STORE_TAMPERED");
    expect(tamperedRes.predicates[3]!.reason_code).toBe("TAMPERED_EVIDENCE");
  }, 120_000);

  it("verifies extended v0.5 predicates, 6-state classifications, unsupported claims, and misleading test detection", async () => {
    const repo = makeGitRepo("ascout-pred-v05-");
    writeFileSync(join(repo, "to-delete.ts"), "export const gone = true;\n", "utf8");
    writeFileSync(join(repo, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }), "utf8");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "add files and lock"]);

    // Modify working tree: create new file, delete tracked file, keep non-empty node_modules present
    writeFileSync(join(repo, "new-feature.ts"), "export const created = true;\n", "utf8");
    rmSync(join(repo, "to-delete.ts"));
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    writeFileSync(join(repo, "node_modules", ".package-lock.json"), "{}", "utf8");
    const s = composeSourceState(repo);
    const evSrc = toEvSource(s);

    // Record benchmark, verify, check (with 0 tests / skipped tests), and review (with REV013)
    const benchEv = await recordEvidenceV1(repo, {
      kind: "benchmark",
      verdict: "COMPLETE",
      exit_code: 0,
      summary: "benchmark ok",
      payload: { total_cases: 12 },
      source: evSrc,
    });
    const ciEv = await recordEvidenceV1(repo, {
      kind: "verify",
      verdict: "VERIFIED",
      exit_code: 0,
      summary: "pr/ci ok",
      payload: { pr_number: 42, environment_name: "staging" },
      source: evSrc,
    });
    const checkZeroTests = await recordEvidenceV1(repo, {
      kind: "test",
      verdict: "PASS",
      exit_code: 0,
      summary: "zero tests",
      payload: { executed: 0, skipped: 0 },
      source: evSrc,
    });
    const checkSkipped = await recordEvidenceV1(repo, {
      kind: "test",
      verdict: "PASS",
      exit_code: 0,
      summary: "skipped tests",
      payload: { tests_run: 4, skipped: 2 },
      source: evSrc,
    });

    const manifestPayload = {
      version: 1,
      strict_kinds: false,
      claims: [
        { id: "fc-ok", kind: "files_created", paths: ["new-feature.ts"] },
        { id: "fc-bad", kind: "files_created", paths: ["README.md"] },
        { id: "fd-ok", kind: "files_deleted", paths: ["to-delete.ts"] },
        { id: "fd-bad", kind: "files_deleted", paths: ["README.md"] },
        { id: "dep-ok", kind: "dependencies_installed" },
        { id: "bench-ok", kind: "benchmark_verified", evidence_id: benchEv.evidence_id, min_cases: 10 },
        { id: "bench-low", kind: "benchmark_verified", evidence_id: benchEv.evidence_id, min_cases: 50 },
        { id: "git-ok", kind: "git_commit_verified", commit_subject: "add files", paths: ["to-delete.ts"] },
        { id: "fc-plain", kind: "files_changed", paths: ["new-feature.ts"] },
        { id: "git-bad-sha", kind: "git_commit_verified", commit_sha: "not-a-sha" },
        { id: "git-miss-sha", kind: "git_commit_verified", commit_sha: "deadbeef1234" },
        { id: "git-bad-subj", kind: "git_commit_verified", commit_subject: "nonexistent subject" },
        { id: "git-bad-path", kind: "git_commit_verified", paths: ["never-touched.ts"] },
        { id: "pr-ok", kind: "pull_request_verified", evidence_id: ciEv.evidence_id, pr_number: 42 },
        { id: "pr-bad", kind: "pull_request_verified", evidence_id: ciEv.evidence_id, pr_number: 99 },
        { id: "ci-ok", kind: "ci_verified", evidence_id: ciEv.evidence_id },
        { id: "dep-env-ok", kind: "deployment_verified", evidence_id: ciEv.evidence_id, environment_name: "staging" },
        { id: "dep-env-bad", kind: "deployment_verified", evidence_id: ciEv.evidence_id, environment_name: "prod" },
        { id: "test-zero", kind: "tests_passed", evidence_id: checkZeroTests.evidence_id },
        { id: "test-skip-block", kind: "tests_passed", evidence_id: checkSkipped.evidence_id },
        { id: "test-skip-ok", kind: "tests_passed", evidence_id: checkSkipped.evidence_id, allow_skipped: true },
        { id: "proj-incomplete", kind: "project_completed", required_domains: ["check"] },
        { id: "future-kind", kind: "future_custom_predicate" },
      ],
    };
    writeFileSync(join(repo, "claims-v05.json"), JSON.stringify(manifestPayload), "utf8");
    const loaded = loadClaimManifestV1(repo, "claims-v05.json");
    expect(loaded.kind).toBe("ok");
    if (loaded.kind === "ok") {
      const rep = await verifyClaimsV1(repo, loaded.pathRel, loaded.manifest, { readSourceState: () => s });
      const byId = new Map(rep.predicates.map((p) => [p.id, p]));
      expect(byId.get("fc-ok")).toMatchObject({ status: "VERIFIED", classification: "VERIFIED" });
      expect(byId.get("fc-bad")).toMatchObject({ status: "REFUTED", reason_code: "FILES_CREATED_CONTRADICTED" });
      expect(byId.get("fd-ok")).toMatchObject({ status: "VERIFIED", classification: "VERIFIED" });
      expect(byId.get("fd-bad")).toMatchObject({ status: "REFUTED", reason_code: "FILES_DELETED_CONTRADICTED" });
      expect(byId.get("dep-ok")).toMatchObject({ status: "VERIFIED", reason_code: "DEPENDENCIES_INSTALLED" });
      expect(byId.get("bench-ok")?.status).toBe("VERIFIED");
      expect(byId.get("bench-low")?.reason_code).toBe("INSUFFICIENT_BENCHMARK_CASES");
      expect(byId.get("git-ok")?.status).toBe("VERIFIED");
      expect(byId.get("git-bad-sha")).toMatchObject({ status: "REFUTED", reason_code: "INVALID_COMMIT_REF" });
      expect(byId.get("git-miss-sha")).toMatchObject({ status: "REFUTED", reason_code: "COMMIT_NOT_FOUND" });
      expect(byId.get("git-bad-subj")).toMatchObject({ status: "REFUTED", reason_code: "COMMIT_SUBJECT_MISMATCH" });
      expect(byId.get("git-bad-path")).toMatchObject({ status: "REFUTED", reason_code: "COMMIT_PATHS_MISMATCH" });
      expect(byId.get("pr-ok")?.status).toBe("VERIFIED");
      expect(byId.get("pr-bad")?.reason_code).toBe("UNRELATED_CONTEXT_EVIDENCE");
      expect(byId.get("ci-ok")?.status).toBe("VERIFIED");
      expect(byId.get("dep-env-ok")?.status).toBe("VERIFIED");
      expect(byId.get("dep-env-bad")?.reason_code).toBe("UNRELATED_CONTEXT_EVIDENCE");
      expect(byId.get("test-zero")).toMatchObject({ status: "REFUTED", reason_code: "ZERO_TESTS_EXECUTED" });
      expect(byId.get("test-skip-block")).toMatchObject({ status: "INCOMPLETE", reason_code: "SKIPPED_TESTS_PRESENT" });
      expect(byId.get("test-skip-ok")?.status).toBe("VERIFIED");
      expect(byId.get("proj-incomplete")?.reason_code).toBe("INSUFFICIENT_DOMAIN_EVIDENCE");
      expect(byId.get("future-kind")).toMatchObject({
        status: "NOT_VERIFIED",
        classification: "UNSUPPORTED_CLAIM",
        reason_code: "UNSUPPORTED_CLAIM_KIND",
      });
    }

    // project_completed REFUTED when deterministic domain fails, plus tests_passed REFUTED by REV013 review finding
    await recordEvidenceV1(repo, {
      kind: "review",
      verdict: "FINDINGS",
      exit_code: 1,
      summary: "rev013",
      payload: { findings: [{ rule_id: "REV013" }] },
      source: evSrc,
    });
    await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "check ok",
      payload: { tasks: [{ task_id: "test", status: "PASS" }] },
      source: evSrc,
    });
    const revRefRep = await verifyClaimsV1(repo, "claims-v05.json", {
      version: 1,
      claims: [
        { id: "rev-mislead", kind: "tests_passed" },
        { id: "proj-block", kind: "project_completed" },
      ],
    }, { readSourceState: () => s });
    expect(revRefRep.predicates[0]).toMatchObject({ status: "REFUTED", reason_code: "MISLEADING_TEST_EVIDENCE" });
    expect(revRefRep.predicates[1]).toMatchObject({ status: "REFUTED", reason_code: "PROJECT_COMPLETION_BLOCKED" });

    // project_completed VERIFIED via release or default domains + dependencies_installed fallback when node_modules missing
    rmSync(join(repo, "node_modules"), { recursive: true, force: true });
    const repoClean = makeGitRepo("ascout-proj-ok-");
    const sClean = composeSourceState(repoClean);
    const evClean = toEvSource(sClean);
    await recordEvidenceV1(repoClean, { kind: "release", verdict: "READY", exit_code: 0, summary: "ready", payload: { ok: true }, source: evClean });
    await recordEvidenceV1(repoClean, { kind: "check", verdict: "PASS", exit_code: 0, summary: "chk", payload: { ok: true }, source: evClean });
    await recordEvidenceV1(repoClean, { kind: "review", verdict: "COMPLETE", exit_code: 0, summary: "rev", payload: { ok: true }, source: evClean });
    await recordEvidenceV1(repoClean, { kind: "review", verdict: "FINDINGS", exit_code: 1, summary: "rev-nofindings", payload: { ok: false }, source: evClean });
    await recordEvidenceV1(repoClean, { kind: "review", verdict: "FINDINGS", exit_code: 1, summary: "rev-nonrec", payload: { findings: ["raw", { rule_id: "REV001" }] }, source: evClean });
    const benchNoTotal = await recordEvidenceV1(repoClean, { kind: "benchmark", verdict: "COMPLETE", exit_code: 0, summary: "bm", payload: { ok: true }, source: evClean });
    const okProj = await verifyClaimsV1(repoClean, "claims.json", {
      version: 1,
      claims: [
        { id: "p-rel", kind: "project_completed" },
        { id: "p-miss-ev", kind: "project_completed", evidence_id: "ev-missing", required_domains: ["check"] },
        { id: "dep-fb", kind: "dependencies_installed" },
        { id: "t-plain", kind: "tests_passed" },
        { id: "bm-no-min", kind: "benchmark_verified", evidence_id: benchNoTotal.evidence_id },
        { id: "bm-no-total", kind: "benchmark_verified", evidence_id: benchNoTotal.evidence_id, min_cases: 1 },
        { id: "git-no-paths", kind: "git_commit_verified" },
        { id: "git-dot-path", kind: "git_commit_verified", paths: ["./README.md"] },
        { id: "opt-unsup", kind: "custom_opt_kind" as unknown as "tests_passed" },
      ],
    }, { readSourceState: () => sClean, allowUnsupportedClaims: true });
    const okById = new Map(okProj.predicates.map((p) => [p.id, p]));
    expect(okById.get("p-rel")?.status).toBe("VERIFIED");
    expect(okById.get("p-miss-ev")).toMatchObject({ status: "NOT_VERIFIED", reason_code: "MISSING_EVIDENCE" });
    expect(okById.get("t-plain")?.status).toBe("VERIFIED");
    expect(okById.get("bm-no-min")?.status).toBe("VERIFIED");
    expect(okById.get("bm-no-total")?.reason_code).toBe("INSUFFICIENT_BENCHMARK_CASES");
    expect(okById.get("git-no-paths")?.status).toBe("VERIFIED");
    expect(okById.get("git-dot-path")?.status).toBe("VERIFIED");
    expect(okById.get("opt-unsup")?.reason_code).toBe("UNSUPPORTED_CLAIM_KIND");

    // REV014 review finding also refutes tests_passed
    await recordEvidenceV1(repoClean, { kind: "review", verdict: "FINDINGS", exit_code: 1, summary: "rev014", payload: { findings: [{ rule_id: "REV014" }] }, source: evClean });
    const rev14Rep = await verifyClaimsV1(repoClean, "claims.json", { version: 1, claims: [{ id: "t-14", kind: "tests_passed" }] }, { readSourceState: () => sClean });
    expect(rev14Rep.predicates[0]).toMatchObject({ status: "REFUTED", reason_code: "MISLEADING_TEST_EVIDENCE" });
  }, 120_000);

  it("verifies domain-only project completion, dependency checks, stale/tampered precedence, and edge guards", async () => {
    // Domain-only project_completed VERIFIED without release evidence + tasks:[] failure
    const repoDom = makeGitRepo("ascout-dom-only-");
    const sDom = composeSourceState(repoDom);
    const evDom = toEvSource(sDom);
    const chkDomEv = await recordEvidenceV1(repoDom, { kind: "check", verdict: "PASS", exit_code: 0, summary: "chk-ok", payload: { ok: true }, source: evDom });
    const emptyTasksEv = await recordEvidenceV1(repoDom, { kind: "check", verdict: "PASS", exit_code: 0, summary: "empty-tasks", payload: { tasks: [] }, source: evDom });
    const domOnlyRep = await verifyClaimsV1(repoDom, "claims.json", {
      version: 1,
      claims: [
        { id: "p-dom-ok", kind: "project_completed", required_domains: ["check"] },
        { id: "p-chk-ev", kind: "project_completed", evidence_id: chkDomEv.evidence_id },
        { id: "t-empty-tasks", kind: "tests_passed", evidence_id: emptyTasksEv.evidence_id },
      ],
    }, { readSourceState: () => sDom });
    const domById = new Map(domOnlyRep.predicates.map((p) => [p.id, p]));
    expect(domById.get("p-dom-ok")?.status).toBe("VERIFIED");
    expect(domById.get("p-chk-ev")).toMatchObject({ status: "NOT_VERIFIED", reason_code: "MISSING_EVIDENCE" });
    expect(domById.get("t-empty-tasks")).toMatchObject({ status: "INCOMPLETE", reason_code: "NARROW_EVIDENCE_NO_TEST_TASK" });

    // Empty node_modules without evidence does not verify dependencies_installed, and explicit missing evidence_id fails closed
    const repoEmptyNm = makeGitRepo("ascout-empty-nm-");
    const sEmptyNm = composeSourceState(repoEmptyNm);
    mkdirSync(join(repoEmptyNm, "node_modules"), { recursive: true });
    writeFileSync(join(repoEmptyNm, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }), "utf8");
    const depRepoRep = await verifyClaimsV1(repoEmptyNm, "claims.json", {
      version: 1,
      claims: [
        { id: "dep-empty-nm", kind: "dependencies_installed" },
        { id: "dep-explicit-miss", kind: "dependencies_installed", evidence_id: "missing-dep-ev" },
      ],
    }, { readSourceState: () => sEmptyNm });
    expect(depRepoRep.predicates[0]).toMatchObject({ status: "NOT_VERIFIED", reason_code: "MISSING_EVIDENCE" });
    expect(depRepoRep.predicates[1]).toMatchObject({ status: "NOT_VERIFIED", reason_code: "MISSING_EVIDENCE" });

    // Stale & tampered precedence on project_completed
    writeFileSync(join(repoDom, "bump.txt"), "bump\n", "utf8");
    git(repoDom, ["add", "."]);
    git(repoDom, ["commit", "-m", "advance head so chkDomEv is stale"]);
    const sDom2 = composeSourceState(repoDom);
    const staleProjRep = await verifyClaimsV1(repoDom, "claims.json", {
      version: 1,
      claims: [
        { id: "p-stale", kind: "project_completed", required_domains: ["check"] },
        { id: "p-dom-two", kind: "project_completed", required_domains: ["check", "security"] },
      ],
    }, { readSourceState: () => sDom2 });
    expect(staleProjRep.predicates[0]).toMatchObject({ status: "INCOMPLETE", reason_code: "STALE_EVIDENCE", classification: "STALE_EVIDENCE" });
    expect(staleProjRep.predicates[1]).toMatchObject({ status: "INCOMPLETE", reason_code: "STALE_EVIDENCE" });

    const repoTamper = makeGitRepo("ascout-tamper-proj-");
    const sTamp = composeSourceState(repoTamper);
    const evTamp = toEvSource(sTamp);
    const chkTamp = await recordEvidenceV1(repoTamper, { kind: "check", verdict: "PASS", exit_code: 0, summary: "chk-ok", payload: { ok: true }, source: evTamp });
    mkdirSync(join(repoTamper, "node_modules"), { recursive: true });
    writeFileSync(join(repoTamper, "node_modules", ".package-lock.json"), "{}", "utf8");
    writeFileSync(join(repoTamper, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: {} }), "utf8");
    writeFileSync(join(repoTamper, ".ascout", "evidence", `${chkTamp.evidence_id}.json`), JSON.stringify({ tampered: true }), "utf8");
    const tamperedProjRep = await verifyClaimsV1(repoTamper, "claims.json", {
      version: 1,
      claims: [
        { id: "dep-tampered", kind: "dependencies_installed" },
        { id: "p-tampered", kind: "project_completed", required_domains: ["check"] },
      ],
    }, { readSourceState: () => sTamp });
    expect(tamperedProjRep.predicates[0]).toMatchObject({ status: "INCOMPLETE", reason_code: "EVIDENCE_STORE_TAMPERED" });
    expect(tamperedProjRep.predicates[1]).toMatchObject({ status: "INCOMPLETE", reason_code: "EVIDENCE_STORE_TAMPERED", classification: "INVALID_EVIDENCE" });

    // Strict mode rejects unknown kind in both loadClaimManifestV1 and verifyClaimsV1
    writeFileSync(join(repoDom, "bad-unknown-kind.json"), JSON.stringify({ version: 1, claims: [{ kind: "unsupported_future" }] }), "utf8");
    expect(loadClaimManifestV1(repoDom, "bad-unknown-kind.json").kind).toBe("error");
    expect(loadClaimManifestV1(repoDom, "bad-unknown-kind.json", { allowUnsupportedClaims: true }).kind).toBe("ok");
    await expect(verifyClaimsV1(repoDom, "claims.json", { version: 1, claims: [{ kind: "bogus" as unknown as "tests_passed" }] })).rejects.toThrow("Unsupported claim predicate kind");

    // Bad manifest options & validation edge cases (including required_domains & git_commit_verified paths)
    writeFileSync(join(repoDom, "bad-strict.json"), JSON.stringify({ version: 1, strict_kinds: "no", claims: [] }), "utf8");
    expect(loadClaimManifestV1(repoDom, "bad-strict.json").kind).toBe("error");
    writeFileSync(join(repoDom, "bad-allow-skip.json"), JSON.stringify({ version: 1, claims: [{ kind: "tests_passed", allow_skipped: "yes" }] }), "utf8");
    expect(loadClaimManifestV1(repoDom, "bad-allow-skip.json").kind).toBe("error");
    writeFileSync(join(repoDom, "bad-req-doms.json"), JSON.stringify({ version: 1, claims: [{ kind: "project_completed", required_domains: [] }] }), "utf8");
    expect(loadClaimManifestV1(repoDom, "bad-req-doms.json").kind).toBe("error");
    writeFileSync(join(repoDom, "bad-req-dom-str.json"), JSON.stringify({ version: 1, claims: [{ kind: "project_completed", required_domains: [123] }] }), "utf8");
    expect(loadClaimManifestV1(repoDom, "bad-req-dom-str.json").kind).toBe("error");
    writeFileSync(join(repoDom, "good-req-doms.json"), JSON.stringify({ version: 1, claims: [{ id: "p-d", kind: "project_completed", required_domains: ["check", "review"] }] }), "utf8");
    const goodDomLoad = loadClaimManifestV1(repoDom, "good-req-doms.json");
    expect(goodDomLoad.kind).toBe("ok");
    if (goodDomLoad.kind === "ok") {
      expect(goodDomLoad.manifest.claims[0]?.required_domains).toEqual(["check", "review"]);
    }
    await expect(verifyClaimsV1(repoDom, "claims.json", { version: 1, claims: [{ kind: "files_created", paths: [] }] })).rejects.toThrow();
    await expect(verifyClaimsV1(repoDom, "claims.json", { version: 1, claims: [{ kind: "files_deleted", paths: [123 as unknown as string] }] })).rejects.toThrow();
    await expect(verifyClaimsV1(repoDom, "claims.json", { version: 1, claims: [{ kind: "files_created", paths: ["../bad"] }] })).rejects.toThrow();
    await expect(verifyClaimsV1(repoDom, "claims.json", { version: 1, claims: [{ kind: "git_commit_verified", paths: ["../escape"] }] })).rejects.toThrow();
    await expect(verifyClaimsV1(repoDom, "claims.json", { version: 1, claims: [{ kind: "project_completed", required_domains: [] }] })).rejects.toThrow();

    expect(classifyPredicateResultV1("INCOMPLETE", "STALE_EVIDENCE")).toBe("STALE_EVIDENCE");
    expect(classifyPredicateResultV1("INCOMPLETE", "TAMPERED_EVIDENCE")).toBe("INVALID_EVIDENCE");
  }, 150_000);
});
