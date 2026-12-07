#!/usr/bin/env node
/**
 * Compares Ascout's local security & deterministic review checks against locally installed developer
 * tools (`tsc`, `npm audit`, `graft`, and optional `ocr`) on a seeded ephemeral git fixture.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const cliPath = join(repoRoot, "dist", "cli.js");

function parseArgs(argv) {
  let outPath = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--out" && typeof argv[i + 1] === "string") {
      outPath = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { outPath };
}

function cleanGitEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.toUpperCase().startsWith("GIT_")) env[k] = v;
  }
  return env;
}

function runTimed(cmd, args, cwd) {
  const env = cleanGitEnv();
  const isWinBatch = process.platform === "win32" && /\.(?:cmd|bat)$/iu.test(cmd);
  const execCmd = isWinBatch ? (process.env.ComSpec ?? "cmd.exe") : cmd;
  const execArgs = isWinBatch ? ["/d", "/c", cmd, ...args] : args;
  const start = Date.now();
  const res = spawnSync(execCmd, execArgs, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 60_000,
  });
  const duration_ms = Date.now() - start;
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    error: res.error ? String(res.error.code ?? res.error.message) : null,
    duration_ms,
  };
}

function findCommand(name) {
  const probe = process.platform === "win32" ? "where.exe" : "which";
  const res = spawnSync(probe, [name], { encoding: "utf8", timeout: 10_000 });
  if (res.status !== 0) return null;
  const lines = (res.stdout ?? "").split(/\r?\n/u).map((s) => s.trim()).filter(Boolean);
  if (process.platform === "win32") {
    const winExec = lines.find((line) => /\.(?:exe|cmd|bat)$/iu.test(line));
    return winExec ?? lines[0] ?? null;
  }
  return lines[0] ?? null;
}

function createSeededFixture() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-compare-")));
  const env = cleanGitEnv();
  const git = (args) => execFileSync("git", args, { cwd: dir, env, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.name", "Ascout Compare"]);
  git(["config", "user.email", "compare@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, "README.md"), "# Seeded Comparison Fixture\n", "utf8");
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "compare-fixture", version: "1.0.0", private: true }, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(
    join(dir, "tsconfig.json"),
    `${JSON.stringify({ compilerOptions: { target: "ES2022", module: "NodeNext", strict: true, noEmit: true } }, null, 2)}\n`,
    "utf8",
  );
  git(["add", "."]);
  git(["commit", "-q", "-m", "base"]);

  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "clean.ts"), "export function add(a: number, b: number): number { return a + b; }\n", "utf8");
  const evalFn = ["ev", "al"].join("");
  const rfSync = ["readFile", "Sync"].join("");
  const md5Str = ["m", "d5"].join("");
  writeFileSync(
    join(dir, "src", "issues.ts"),
    [
      'import { createHash } from "node:crypto";',
      `import { ${rfSync} } from "node:fs";`,
      `export const badType: number = "wrong-type";`,
      `export const weakHash = (s: string) => createHash("${md5Str}").update(s).digest("hex");`,
      `export const dyn = (code: string) => ${evalFn}(code);`,
      `export const trav = (req: { query: { p: string } }) => ${rfSync}(req.query.p);`,
      "export function swallow() { try { return 1; } catch {} }",
      "",
    ].join("\n"),
    "utf8",
  );
  return dir;
}

function main() {
  if (!existsSync(cliPath)) {
    throw new Error("Built CLI not found at dist/cli.js; run `npm run build` first.");
  }
  const { outPath } = parseArgs(process.argv.slice(2));
  const fixture = createSeededFixture();
  try {
    const secRun = runTimed(process.execPath, [cliPath, "security", "--format", "json"], fixture);
    const revRun = runTimed(process.execPath, [cliPath, "review", "--format", "json"], fixture);
    const secJson = JSON.parse(secRun.stdout);
    const revJson = JSON.parse(revRun.stdout);

    const localTscJs = join(repoRoot, "node_modules", "typescript", "bin", "tsc");
    const tscBin = existsSync(localTscJs) ? process.execPath : findCommand("tsc");
    const tscArgs = existsSync(localTscJs) ? [localTscJs, "--noEmit"] : ["--noEmit"];
    let tscEntry = { tool: "tsc", available: false, status: "unavailable" };
    if (tscBin !== null) {
      const tscRun = runTimed(tscBin, tscArgs, fixture);
      const diagCount = tscRun.stdout.split(/\r?\n/u).filter((l) => /error TS\d+:/u.test(l)).length;
      tscEntry = {
        tool: "tsc",
        available: true,
        status: tscRun.status === 0 ? "PASS" : "DIAGNOSTICS",
        exit_code: tscRun.status,
        duration_ms: tscRun.duration_ms,
        type_error_count: diagCount,
      };
    }

    const npmBin = findCommand("npm");
    let npmAuditEntry = { tool: "npm-audit", available: false, status: "unavailable" };
    if (npmBin !== null) {
      const auditRun = runTimed(npmBin, ["audit", "--json", "--offline"], fixture);
      let summary = "executed";
      try {
        const parsed = JSON.parse(auditRun.stdout || "{}");
        summary = typeof parsed.error?.code === "string" ? parsed.error.code : "parsed";
      } catch {
        summary = "non_json";
      }
      npmAuditEntry = {
        tool: "npm-audit",
        available: true,
        status: summary,
        exit_code: auditRun.status,
        duration_ms: auditRun.duration_ms,
      };
    }

    const graftBin = findCommand("graft");
    let graftEntry = { tool: "graft", available: false, status: "unavailable" };
    if (graftBin !== null) {
      const gVer = runTimed(graftBin, ["--version"], fixture);
      graftEntry = {
        tool: "graft",
        available: true,
        version: gVer.stdout.trim().split(/\r?\n/u)[0] ?? "",
        status: gVer.status === 0 ? "AVAILABLE" : "ERROR",
        duration_ms: gVer.duration_ms,
      };
    }

    const ocrBin = findCommand("ocr");
    let ocrEntry = { tool: "ocr", available: false, status: "unavailable" };
    if (ocrBin !== null) {
      const oVer = runTimed(ocrBin, ["--version"], fixture);
      ocrEntry = {
        tool: "ocr",
        available: true,
        version: oVer.stdout.trim().split(/\r?\n/u)[0] ?? "",
        status: oVer.status === 0 ? "AVAILABLE" : "ERROR",
        duration_ms: oVer.duration_ms,
      };
    }

    const report = {
      schema_version: 1,
      platform: process.platform,
      node_version: process.version,
      scope_note:
        "Deterministic local comparison on a single seeded synthetic TypeScript fixture; measures distinct static rules vs typecheck vs lockfile audit capabilities, not open-world equivalence.",
      tools: {
        ascout_security: {
          available: true,
          exit_code: secRun.status,
          duration_ms: secRun.duration_ms,
          finding_count: secJson.findings.length,
          rule_ids: [...new Set(secJson.findings.map((f) => f.rule_id))],
        },
        ascout_review: {
          available: true,
          exit_code: revRun.status,
          duration_ms: revRun.duration_ms,
          finding_count: revJson.findings.length,
          rule_ids: [...new Set(revJson.findings.map((f) => f.rule_id))],
        },
        tsc: tscEntry,
        npm_audit: npmAuditEntry,
        graft: graftEntry,
        ocr: ocrEntry,
      },
    };
    const encoded = `${JSON.stringify(report, null, 2)}\n`;
    if (outPath !== null) {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, encoded, "utf8");
    }
    process.stdout.write(encoded);
  } finally {
    try {
      rmSync(fixture, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
    } catch {
      // Best-effort cleanup of ephemeral tmp dir on Windows when FS handles linger briefly.
    }
  }
}

main();
