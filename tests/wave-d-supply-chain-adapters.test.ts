import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  discoverExternalToolV1,
  parseSarif210ToExternalFindingsV1,
  runOptionalExternalAdapterV1,
} from "../src/assurance/security/external-adapters.js";
import {
  collectLockfilePackagesForFileV1,
  computeSupplyChainDeltaV1,
  generateCycloneDxSbomV1,
  loadLocalOsvDatabaseV1,
} from "../src/assurance/security/supply-chain.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "ascout-waved-"): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe("Wave D: Supply-Chain Lockfiles, Local --osv-db, Delta & Hardened SARIF Adapters", () => {
  it("parses poetry.lock, uv.lock, go.sum, go.mod, and pom.xml and feeds CycloneDX SBOM generation", () => {
    const poetry = [
      "[[package]]",
      'name = "Requests"',
      'version = "2.31.0"',
      'category = "main"',
      "",
      "[metadata]",
      'lock-version = "2.0"',
    ].join("\n");
    expect(collectLockfilePackagesForFileV1("poetry.lock", poetry)[0]).toMatchObject({
      ecosystem: "pypi",
      name: "Requests",
      version: "2.31.0",
      purl: "pkg:pypi/requests@2.31.0",
    });

    const uv = ['[[package]]', 'name = "pydantic"', 'version = "2.9.2"', "[[package]]", 'name = "orphan"'].join("\n");
    expect(collectLockfilePackagesForFileV1("uv.lock", uv)).toHaveLength(1);

    const goSum = [
      "github.com/pkg/errors v0.9.1/go.mod h1:bwawxfHBFNV+L2hUp1rHADufV3IMtnDRdf1r5NINEl0=",
      "github.com/pkg/errors v0.9.1 h1:FEBLx1zS214owpjy7qsBeixbURkuhQAwrK5UwLGTwt4=",
      "golang.org/x/sys v0.20.0 h1:abc=",
      "golang.org/x/sys v0.20.0/go.mod h1:def=",
      "not a valid go sum line",
    ].join("\n");
    const goSumPkgs = collectLockfilePackagesForFileV1("go.sum", goSum);
    expect(goSumPkgs).toHaveLength(2);
    expect(goSumPkgs[0]!.integrity).toBe("h1:FEBLx1zS214owpjy7qsBeixbURkuhQAwrK5UwLGTwt4=");

    const goMod = [
      "module example.com/app",
      "require github.com/google/uuid v1.6.0",
      "require (",
      "  golang.org/x/crypto v0.21.0 // indirect",
      "  // comment inside require",
      ")",
    ].join("\n");
    const goModPkgs = collectLockfilePackagesForFileV1("go.mod", goMod);
    expect(goModPkgs.map((p) => p.purl)).toEqual([
      "pkg:go/github.com/google/uuid@1.6.0",
      "pkg:go/golang.org/x/crypto@0.21.0",
    ]);

    const pom = [
      "<project><dependencies>",
      "  <dependency><groupId>org.apache.commons</groupId><artifactId>commons-lang3</artifactId><version>3.14.0</version></dependency>",
      "  <dependency><groupId>org.example</groupId><artifactId>prop-skip</artifactId><version>${project.version}</version></dependency>",
      "</dependencies></project>",
    ].join("\n");
    const pomPkgs = collectLockfilePackagesForFileV1("pom.xml", pom);
    expect(pomPkgs).toHaveLength(1);
    expect(pomPkgs[0]!.purl).toBe("pkg:maven/org.apache.commons/commons-lang3@3.14.0");

    const repo = makeTempDir();
    writeFileSync(join(repo, "poetry.lock"), poetry, "utf8");
    writeFileSync(join(repo, "go.mod"), goMod, "utf8");
    const sbom = generateCycloneDxSbomV1(repo, { timestamp: "2026-12-08T00:00:00Z" });
    expect(sbom.components.map((c) => c.purl)).toEqual([
      "pkg:pypi/requests@2.31.0",
      "pkg:go/github.com/google/uuid@1.6.0",
      "pkg:go/golang.org/x/crypto@0.21.0",
    ]);
  });

  it("loads local offline --osv-db directories securely and computes dependency/advisory deltas", () => {
    const dir = makeTempDir();
    const dbDir = join(dir, "osv");
    mkdirSync(dbDir, { recursive: true });
    mkdirSync(join(dbDir, "subdir.json"), { recursive: true });

    const singleAdvFile = join(dir, "single-osv.json");
    writeFileSync(
      singleAdvFile,
      JSON.stringify({
        id: "RUSTSEC-2026-0001",
        summary: "Critical serde bug",
        database_specific: { severity: "CRITICAL" },
        affected: [
          {
            package: { ecosystem: "crates.io", name: "serde" },
            ranges: [{ events: [{ introduced: "1.0.0" }, { fixed: "1.0.200" }] }],
          },
        ],
      }),
      "utf8",
    );
    const singleLoad = loadLocalOsvDatabaseV1(singleAdvFile);
    expect(singleLoad.files_loaded).toBe(1);
    expect(singleLoad.advisories[0]).toMatchObject({ id: "RUSTSEC-2026-0001", ecosystem: "cargo", severity: "critical" });

    writeFileSync(
      join(dbDir, "01-arr.json"),
      JSON.stringify([
        "bad-item",
        {
          id: "GHSA-arr-1",
          details: "Details fallback summary",
          affected: [
            null,
            { package: {}, ranges: [] },
            { package: { ecosystem: "UnknownEco", name: "x" }, ranges: [] },
            {
              ruleId: "GHSA-multi-range",
              package: { ecosystem: "Go", name: "golang.org/x/crypto" },
              database_specific: { severity: "HIGH" },
              ranges: [
                null,
                {
                  events: [
                    "bad-ev",
                    { introduced: "0.0.0" },
                    { fixed: "0.25.0" },
                    { fixed: "0.25.1" },
                    { introduced: "1.0.0" },
                    { fixed: "1.0.4" },
                    { introduced: "2.0.0" },
                  ],
                },
              ],
            },
            {
              package: { ecosystem: "Maven", name: "org.example:no-fix" },
              ranges: [{ events: [{ introduced: "1.0.0" }] }],
            },
          ],
        },
        { id: "NO-AFFECTED" },
      ]),
      "utf8",
    );
    writeFileSync(
      join(dbDir, "02-wrap.json"),
      JSON.stringify({
        advisories: [
          {
            id: "PYSEC-2026-99",
            database_specific: { severity: "LOW" },
            affected: [{ package: { ecosystem: "PyPI", name: "requests" }, ranges: [{ events: [{ fixed: "2.32.0" }] }] }],
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      join(dbDir, "03-vulns.json"),
      JSON.stringify({
        vulns: [
          {
            id: "GHSA-npm-1",
            affected: [{ package: { ecosystem: "npm", name: "mini-lib" }, ranges: [{ events: [{ fixed: "2.0.0" }] }] }],
          },
        ],
      }),
      "utf8",
    );
    writeFileSync(join(dbDir, "04-bad.json"), "{broken-json", "utf8");
    writeFileSync(join(dbDir, "05-scalar.json"), '"just-a-string"', "utf8");
    writeFileSync(join(dbDir, "ignore.txt"), "text", "utf8");
    writeFileSync(join(dir, "hl-src.json"), "{}", "utf8");
    linkSync(join(dir, "hl-src.json"), join(dbDir, "06-hardlink.json"));

    const dirLoad = loadLocalOsvDatabaseV1(dbDir, { maxFiles: 6 });
    expect(dirLoad.files_loaded).toBe(4);
    expect(dirLoad.skipped_files).toBeGreaterThanOrEqual(3);
    expect(dirLoad.errors.length).toBeGreaterThanOrEqual(2);
    expect(dirLoad.advisories.map((a) => `${a.id}:${a.introduced}-${a.fixed}`)).toEqual([
      "GHSA-arr-1:0.0.0-0.25.0",
      "GHSA-arr-1:1.0.0-1.0.4",
      "PYSEC-2026-99:0.0.0-2.32.0",
      "GHSA-npm-1:0.0.0-2.0.0",
    ]);
    expect(loadLocalOsvDatabaseV1(dbDir, { maxFiles: 1 }).files_loaded).toBe(1);

    expect(loadLocalOsvDatabaseV1(join(dir, "missing-db")).errors).toHaveLength(1);
    const symDb = join(dir, "sym-osv");
    symlinkSync(dbDir, symDb, process.platform === "win32" ? "junction" : "dir");
    expect(loadLocalOsvDatabaseV1(symDb).errors).toHaveLength(1);

    const basePkgs = collectLockfilePackagesForFileV1(
      "poetry.lock",
      [
        "[[package]]",
        'name = "pyyaml"',
        'version = "5.3.1"',
        "[[package]]",
        'name = "removed-pkg"',
        'version = "1.0.0"',
        "[[package]]",
        'name = "removed-pkg2"',
        'version = "1.0.0"',
        "[[package]]",
        'name = "pyyaml-alt"',
        'version = "1.0.0"',
        "[[package]]",
        'name = "kept"',
        'version = "1.0.0"',
        "[[package]]",
        'name = "kept"',
        'version = "0.9.0"',
        "[[package]]",
        'name = "downgraded"',
        'version = "2.0.0"',
        "[[package]]",
        'name = "downgraded2"',
        'version = "2.0.0"',
      ].join("\n"),
    );
    const headPkgs = collectLockfilePackagesForFileV1(
      "poetry.lock",
      [
        "[[package]]",
        'name = "pyyaml"',
        'version = "5.4.1"',
        "[[package]]",
        'name = "pyyaml-alt"',
        'version = "1.1.0"',
        "[[package]]",
        'name = "kept"',
        'version = "1.0.0"',
        "[[package]]",
        'name = "downgraded"',
        'version = "1.5.0"',
        "[[package]]",
        'name = "downgraded2"',
        'version = "1.5.0"',
        "[[package]]",
        'name = "requests"',
        'version = "2.31.0"',
        "[[package]]",
        'name = "added-pkg2"',
        'version = "1.0.0"',
      ].join("\n"),
    );
    const delta = computeSupplyChainDeltaV1(basePkgs, headPkgs, dirLoad.advisories);
    expect(delta.added.map((p) => p.name)).toEqual(["added-pkg2", "requests"]);
    expect(delta.removed.map((p) => p.name)).toEqual(["removed-pkg2", "removed-pkg"]);
    expect(delta.upgraded[1]).toEqual({
      ecosystem: "pypi",
      name: "pyyaml",
      from_version: "5.3.1",
      to_version: "5.4.1",
      purl_before: "pkg:pypi/pyyaml@5.3.1",
      purl_after: "pkg:pypi/pyyaml@5.4.1",
    });
    expect(delta.upgraded).toHaveLength(2);
    expect(delta.downgraded.map((d) => d.name)).toEqual(["downgraded2", "downgraded"]);
    expect(delta.newly_introduced_advisories.map((m) => m.advisory.id)).toEqual(["PYSEC-2026-99"]);
    expect(delta.resolved_advisories.map((m) => m.advisory.id)).toEqual(["PYSEC-2022-42992"]);
  });

  it("defends SARIF 2.1.0 ingestion against path traversal/BiDi smuggling and executes hardened optional adapters", () => {
    const repo = makeTempDir();
    const containedAbs = join(repo, "src", "app.ts");
    const sarifValidAndHostile = JSON.stringify({
      version: "2.1.0",
      runs: [
        null,
        { results: "bad" },
        {
          tool: { driver: { rules: [{ id: "RULE-ERR", defaultConfiguration: { level: "error" } }] } },
          results: [
            null,
            {
              ruleId: "RULE-ERR",
              message: { text: "Escaped \u001b[31mmsg\u202E!" },
              locations: [{ physicalLocation: { artifactLocation: { uri: `file://${containedAbs.replace(/\\/gu, "/")}` }, region: { startLine: 12 } } }],
            },
            { ruleId: "RULE-NO-LOC", locations: [] },
            { ruleId: "RULE-EMPTY-URI", locations: [{ physicalLocation: { artifactLocation: { uri: "   " } } }] },
            {
              ruleId: "RULE-TRAVERSAL",
              locations: [{ physicalLocation: { artifactLocation: { uri: "../../etc/passwd" }, region: { startLine: 1 } } }],
            },
            {
              ruleId: "RULE-OUTSIDE",
              locations: [{ physicalLocation: { artifactLocation: { uri: "file:///C:/outside/secret.txt" }, region: { startLine: 1 } } }],
            },
            {
              ruleId: "RULE-DRIVE-REL",
              locations: [{ physicalLocation: { artifactLocation: { uri: "C:rel.txt" }, region: { startLine: 1 } } }],
            },
            {
              ruleId: "RULE-POSIX-OUTSIDE",
              locations: [{ physicalLocation: { artifactLocation: { uri: "/outside/secret.txt" }, region: { startLine: 1 } } }],
            },
            {
              ruleId: "RULE-C1-CSI",
              locations: [{ physicalLocation: { artifactLocation: { uri: "src/a\u009Bb.ts" }, region: { startLine: 1 } } }],
            },
            {
              ruleId: "RULE-BAD-URI",
              locations: [{ physicalLocation: { artifactLocation: { uri: "file://src/%ZZbad" }, region: { startLine: 1 } } }],
            },
            {
              ruleId: "RULE-DECODED-BIDI",
              locations: [{ physicalLocation: { artifactLocation: { uri: "file://src/a%E2%80%AEb.ts" }, region: { startLine: 1 } } }],
            },
            {
              ruleId: "RULE-BIDI",
              locations: [{ physicalLocation: { artifactLocation: { uri: "file://src/a\u202Eb.ts" }, region: { startLine: 1 } } }],
            },
            {
              ruleId: "RULE-BAD-LINE",
              locations: [{ physicalLocation: { artifactLocation: { uri: "src/c.ts" }, region: { startLine: 0 } } }],
            },
            {
              ruleId: "RULE-\u0007",
              locations: [{ physicalLocation: { artifactLocation: { uri: "src/c.ts" }, region: { startLine: 1 } } }],
            },
            {
              ruleId: "RULE-NOTE",
              level: "note",
              locations: [{ physicalLocation: { artifactLocation: { uri: "./src/b.ts" } } }],
            },
            {
              ruleId: "RULE-CAP-DROP",
              locations: [{ physicalLocation: { artifactLocation: { uri: "src/d.ts" }, region: { startLine: 2 } } }],
            },
          ],
        },
      ],
    });

    const sarifRes = parseSarif210ToExternalFindingsV1(sarifValidAndHostile, repo, "semgrep", { maxFindings: 2 });
    expect(sarifRes.valid).toBe(true);
    expect(sarifRes.findings).toHaveLength(2);
    expect(sarifRes.findings[0]).toMatchObject({ path: "src/app.ts", line: 12, severity: "high" });
    expect(sarifRes.findings[0]!.message).not.toContain("\u202E");
    expect(sarifRes.findings[1]).toMatchObject({ path: "src/b.ts", line: 1, severity: "low", message: "RULE-NOTE" });
    expect(sarifRes.rejected_count).toBe(14);

    const okSarifDefaultCap = parseSarif210ToExternalFindingsV1(
      JSON.stringify({
        version: "2.1.0",
        runs: [{ results: [{ ruleId: "R0", locations: [{ physicalLocation: { artifactLocation: { uri: "src/z.ts" } } }] }] }],
      }),
      repo,
      "semgrep",
    );
    expect(okSarifDefaultCap.findings[0]!.severity).toBe("medium");

    expect(parseSarif210ToExternalFindingsV1("{bad", repo, "semgrep").valid).toBe(false);
    expect(parseSarif210ToExternalFindingsV1(JSON.stringify({ version: "1.0.0", runs: [] }), repo, "semgrep").valid).toBe(false);
    expect(parseSarif210ToExternalFindingsV1(JSON.stringify({ version: "2.1.0" }), repo, "semgrep").valid).toBe(false);

    // Optional adapter lifecycle: NOT_INSTALLED, EXECUTED, TIMED_OUT, EXEC_FAILED, INVALID_OUTPUT, and real spawn env sanitization
    expect(discoverExternalToolV1(repo, "semgrep", () => null)).toBeNull();
    const hostCargo = discoverExternalToolV1(repo, "clippy");
    expect(hostCargo === null || hostCargo.length > 0).toBe(true);
    expect(runOptionalExternalAdapterV1(repo, "semgrep", { resolveExec: () => null }).status).toBe("NOT_INSTALLED");

    const okSarif = JSON.stringify({
      version: "2.1.0",
      runs: [{ results: [{ ruleId: "R1", locations: [{ physicalLocation: { artifactLocation: { uri: "src/x.ts" }, region: { startLine: 3 } } }] }] }],
    });
    const execOk = runOptionalExternalAdapterV1(repo, "semgrep", {
      resolveExec: () => "/usr/bin/semgrep",
      maxFindings: 5,
      runProcess: () => ({ status: 1, stdout: okSarif }),
    });
    expect(execOk.status).toBe("EXECUTED");
    expect(execOk.findings).toHaveLength(1);

    expect(
      runOptionalExternalAdapterV1(repo, "trivy", {
        resolveExec: () => "/usr/bin/trivy",
        runProcess: () => ({ status: null, stdout: "", timedOut: true }),
      }).status,
    ).toBe("TIMED_OUT");

    expect(
      runOptionalExternalAdapterV1(repo, "ruff", {
        resolveExec: () => "/usr/bin/ruff",
        runProcess: () => ({ status: 2, stdout: "fatal error" }),
      }).status,
    ).toBe("EXEC_FAILED");

    expect(
      runOptionalExternalAdapterV1(repo, "gitleaks", {
        resolveExec: () => "/usr/bin/gitleaks",
        runProcess: () => ({ status: 0, stdout: "{not sarif}" }),
      }).status,
    ).toBe("INVALID_OUTPUT");

    const prevNodeOpts = process.env.NODE_OPTIONS;
    const prevGitDir = process.env.GIT_DIR;
    process.env.NODE_OPTIONS = "--max-old-space-size=512";
    process.env.GIT_DIR = ".git";
    try {
      const realProcRes = runOptionalExternalAdapterV1(repo, "gosec", {
        resolveExec: () => process.execPath,
      });
      expect(realProcRes.status).toBe("EXEC_FAILED");
    } finally {
      if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = prevNodeOpts;
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
    }

    expect(
      runOptionalExternalAdapterV1(repo, "clippy", {
        resolveExec: () => "/usr/bin/cargo",
        runProcess: () => ({
          status: 0,
          stdout: [
            "null",
            JSON.stringify({ reason: "build-script-executed" }),
            JSON.stringify({
              reason: "compiler-message",
              message: {
                code: { code: "clippy::unwrap_used" },
                level: "error",
                message: "Avoid unwrap \u001b[31m!",
                spans: [{ file_name: "src/main.rs", line_start: 14 }],
              },
            }),
            JSON.stringify({
              reason: "compiler-message",
              message: {
                code: { code: "clippy::needless_return" },
                level: "warning",
                spans: [{ file_name: "src/warn.rs", line_start: 3 }],
              },
            }),
            JSON.stringify({
              reason: "compiler-message",
              message: { code: { code: "clippy::bad_code_\u0007" }, spans: [] },
            }),
            JSON.stringify({
              reason: "compiler-message",
              message: { code: { code: "clippy::ok" }, spans: [{ file_name: "../escape.rs", line_start: 1 }] },
            }),
          ].join("\n"),
        }),
      }),
    ).toMatchObject({
      status: "EXECUTED",
      rejected_findings_count: 2,
      findings: [
        { tool_id: "clippy", rule_id: "clippy::unwrap_used", severity: "high", path: "src/main.rs", line: 14 },
        { tool_id: "clippy", rule_id: "clippy::needless_return", severity: "medium", path: "src/warn.rs", line: 3, message: "clippy::needless_return" },
      ],
    });

    expect(
      runOptionalExternalAdapterV1(repo, "clippy", {
        resolveExec: () => "/usr/bin/cargo",
        runProcess: () => ({ status: 0, stdout: "" }),
      }).status,
    ).toBe("INVALID_OUTPUT");

    expect(
      runOptionalExternalAdapterV1(repo, "clippy", {
        resolveExec: () => "/usr/bin/cargo",
        runProcess: () => ({ status: 1, stdout: "{bad-cargo-json" }),
      }).status,
    ).toBe("EXEC_FAILED");

    expect(
      runOptionalExternalAdapterV1(repo, "gosec", {
        resolveExec: () => join(repo, "missing-executable"),
      }).status,
    ).toBe("EXEC_FAILED");
  });
});
