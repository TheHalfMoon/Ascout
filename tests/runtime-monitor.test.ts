import { execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runCli } from "../src/cli.js";
import { composeSourceState } from "../src/check.js";
import { verifyEvidenceV1 } from "../src/evidence/manifest.js";
import { acquireRunLock } from "../src/lock.js";
import type { ProcessRunResult } from "../src/process.js";
import {
  parseRuntimeCliArgsV1,
  runRuntimeCommandV1,
  RuntimeCliUsageError,
} from "../src/runtime/cli-command.js";
import {
  DEFAULT_RUNTIME_CONFIG_PATH,
  executeHttpProbeV1,
  loadRuntimeConfigV1,
  renderRuntimeReportTerminalV1,
  runRuntimeSuiteV1,
  validateLoopbackHttpUrlV1,
} from "../src/runtime/runtime-monitor.js";

const createdDirs: string[] = [];
const openServers: Server[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeGitRepo(prefix = "ascout-rt-"): string {
  const repo = makeTempDir(prefix);
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.name", "Ascout Test"]);
  git(repo, ["config", "user.email", "test@example.invalid"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "README.md"), "# runtime test\n", "utf8");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

async function startLoopbackServer(
  handler: Parameters<typeof createServer>[0],
): Promise<{ readonly url: string; readonly port: number }> {
  const server = createServer(handler);
  openServers.push(server);
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP address for loopback test server");
  }
  return { url: `http://127.0.0.1:${addr.port}`, port: addr.port };
}

async function allocateEphemeralPort(): Promise<number> {
  const probe = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolveListen) => probe.listen(0, "127.0.0.1", resolveListen));
  const addr = probe.address();
  const port = typeof addr === "object" && addr !== null ? addr.port : 0;
  await new Promise<void>((resolveClose) => probe.close(() => resolveClose()));
  return port;
}

function capturedStreams() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    streams: {
      writeStdout: (s: string) => stdout.push(s),
      writeStderr: (s: string) => stderr.push(s),
    },
  };
}

function fakeProcessResult(overrides: Partial<ProcessRunResult> & { readonly stdoutText?: string; readonly stderrText?: string } = {}): ProcessRunResult {
  const outBuf = Buffer.from(overrides.stdoutText ?? "", "utf8");
  const errBuf = Buffer.from(overrides.stderrText ?? "", "utf8");
  return {
    outcome: overrides.outcome ?? "exited",
    exit_code: "exit_code" in overrides ? overrides.exit_code! : 0,
    signal: overrides.signal ?? null,
    timed_out: overrides.timed_out ?? false,
    cleanup_complete: overrides.cleanup_complete ?? true,
    termination_target: "process_group",
    stdout: { bytes: outBuf, captured_bytes: outBuf.byteLength, observed_bytes: outBuf.byteLength, truncated: false },
    stderr: { bytes: errBuf, captured_bytes: errBuf.byteLength, observed_bytes: errBuf.byteLength, truncated: false },
  };
}

afterEach(async () => {
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolveClose) => s.close(() => resolveClose()));
  }
  while (createdDirs.length > 0) {
    rmSync(createdDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe("ascout runtime verification", { timeout: 180_000 }, () => {
  it("parses runtime CLI flags and validates usage constraints", async () => {
    expect(parseRuntimeCliArgsV1([])).toEqual({
      allowChangedCommandSurface: false,
      cleanEnv: false,
      passEnv: [],
      record: false,
      format: "terminal",
    });
    expect(
      parseRuntimeCliArgsV1([
        "--config",
        "cfg.json",
        "--allow-changed-command-surface",
        "--clean-env",
        "--pass-env",
        "HOME",
        "--record",
        "--format",
        "json",
      ]),
    ).toEqual({
      configPath: "cfg.json",
      allowChangedCommandSurface: true,
      cleanEnv: true,
      passEnv: ["HOME"],
      record: true,
      format: "json",
    });

    const invalidSets: readonly (readonly string[])[] = [
      ["--config"],
      ["--config", "--record"],
      ["--config", "a.json", "--config", "b.json"],
      ["--allow-changed-command-surface", "--allow-changed-command-surface"],
      ["--clean-env", "--clean-env"],
      ["--pass-env"],
      ["--pass-env", "BAD=NAME"],
      ["--pass-env", "HOME"],
      ["--record", "--record"],
      ["--format"],
      ["--format", "yaml"],
      ["--format", "json", "--format", "terminal"],
      ["--bogus"],
    ];
    for (const args of invalidSets) {
      expect(() => parseRuntimeCliArgsV1(args)).toThrow(RuntimeCliUsageError);
    }

    const outside = makeTempDir("ascout-rt-out-");
    const origCwd = process.cwd();
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await runCli(["runtime", "--bogus"])).toBe(2);
      expect(await runCli(["doctor", "--format", "json"])).toBe(0);
      process.chdir(outside);
      expect(await runCli(["runtime"])).toBe(2);
      expect(await runCli(["security", "--format", "json"])).toBe(4);
    } finally {
      process.chdir(origCwd);
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it("enforces loopback URLs, containment, and strict runtime JSON schema rules", () => {
    expect(validateLoopbackHttpUrlV1("not a url").ok).toBe(false);
    expect(validateLoopbackHttpUrlV1("file:///etc/passwd").ok).toBe(false);
    expect(validateLoopbackHttpUrlV1("http://user:pass@127.0.0.1:8080").ok).toBe(false);
    expect(validateLoopbackHttpUrlV1("https://example.com/health").ok).toBe(false);
    expect(validateLoopbackHttpUrlV1("http://[::1]:8080/health").ok).toBe(true);
    expect(validateLoopbackHttpUrlV1("https://localhost:3000").ok).toBe(true);

    const repo = makeGitRepo();
    const outside = makeTempDir("ascout-rt-ext-");
    writeFileSync(join(outside, "ext.json"), JSON.stringify({ version: 1, command: ["node", "-v"] }), "utf8");

    expect(loadRuntimeConfigV1(repo, "").kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, "bad\0.json").kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, join(outside, "ext.json")).kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, "../escape.json").kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, "a//b.json").kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, ".ascout/runtime.json").kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, DEFAULT_RUNTIME_CONFIG_PATH)).toEqual({
      kind: "missing",
      configPathRel: DEFAULT_RUNTIME_CONFIG_PATH,
    });

    const outsideLinkDir = makeTempDir("ascout-rt-victim-");
    writeFileSync(join(outsideLinkDir, "ext.json"), JSON.stringify({ version: 1, command: ["node", "-v"] }), "utf8");
    symlinkSync(outside, join(repo, "link-out-dir"), "junction");
    expect(loadRuntimeConfigV1(repo, "link-out-dir/ext.json").kind).toBe("error");
    symlinkSync(outsideLinkDir, join(repo, "dead-dir"), "junction");
    rmSync(outsideLinkDir, { recursive: true, force: true });
    expect(loadRuntimeConfigV1(repo, "dead-dir").kind).toBe("error");

    mkdirSync(join(repo, "subdir"), { recursive: true });
    expect(loadRuntimeConfigV1(repo, "subdir").kind).toBe("error");

    writeFileSync(join(repo, "huge.json"), Buffer.alloc(300 * 1024, 65));
    expect(loadRuntimeConfigV1(repo, "huge.json").kind).toBe("error");

    const tooManyProbes = Array.from({ length: 33 }, () => ({ url: "http://127.0.0.1:8080" }));
    const tooManyPatterns = Array.from({ length: 33 }, (_, idx) => `ERR_${idx}`);

    const invalidConfigs: readonly string[] = [
      "{broken",
      JSON.stringify({ version: 2, command: ["node"] }),
      JSON.stringify({ version: 1, command: [] }),
      JSON.stringify({ version: 1, command: Array.from({ length: 65 }, () => "x") }),
      JSON.stringify({ version: 1, command: ["bad\0"] }),
      JSON.stringify({ version: 1, command: ["node"], readiness_url: 123 }),
      JSON.stringify({ version: 1, command: ["node"], readiness_url: "https://remote.invalid/x" }),
      JSON.stringify({ version: 1, command: ["node"], startup_timeout_ms: 0 }),
      JSON.stringify({ version: 1, command: ["node"], timeout_ms: 999_999 }),
      JSON.stringify({ version: 1, command: ["node"], expected_exit_code: -1 }),
      JSON.stringify({ version: 1, command: ["node"], probes: "nope" }),
      JSON.stringify({ version: 1, command: ["node"], probes: tooManyProbes }),
      JSON.stringify({ version: 1, command: ["node"], probes: [123] }),
      JSON.stringify({ version: 1, command: ["node"], probes: [{ url: 123 }] }),
      JSON.stringify({ version: 1, command: ["node"], probes: [{ url: "https://remote.invalid" }] }),
      JSON.stringify({ version: 1, command: ["node"], probes: [{ url: "http://127.0.0.1:8080", method: "POST" }] }),
      JSON.stringify({ version: 1, command: ["node"], probes: [{ url: "http://127.0.0.1:8080", expected_status: 999 }] }),
      JSON.stringify({ version: 1, command: ["node"], probes: [{ url: "http://127.0.0.1:8080", expected_substring: "" }] }),
      JSON.stringify({ version: 1, command: ["node"], probes: [{ url: "http://127.0.0.1:8080", max_latency_ms: 0 }] }),
      JSON.stringify({ version: 1, command: ["node"], probes: [{ url: "http://127.0.0.1:8080", timeout_ms: 0 }] }),
      JSON.stringify({ version: 1, command: ["node"], error_patterns: "nope" }),
      JSON.stringify({ version: 1, command: ["node"], error_patterns: tooManyPatterns }),
      JSON.stringify({ version: 1, command: ["node"], error_patterns: [""] }),
      JSON.stringify({ version: 1, command: ["node"], restart_check: "yes" }),
    ];
    for (let i = 0; i < invalidConfigs.length; i += 1) {
      writeFileSync(join(repo, `bad-${i}.json`), invalidConfigs[i]!, "utf8");
      expect(loadRuntimeConfigV1(repo, `bad-${i}.json`).kind, `case ${i}`).toBe("error");
    }

    writeFileSync(
      join(repo, DEFAULT_RUNTIME_CONFIG_PATH),
      JSON.stringify({
        version: 1,
        command: [process.execPath, "-e", "console.log(1)"],
        readiness_url: "http://localhost:4311/health",
        startup_timeout_ms: 2000,
        timeout_ms: 5000,
        expected_exit_code: 0,
        probes: [
          {
            id: "health",
            url: "http://127.0.0.1:4311/health",
            method: "HEAD",
            expected_status: 200,
            expected_substring: "ok",
            max_latency_ms: 500,
            timeout_ms: 500,
          },
        ],
        error_patterns: ["FATAL"],
        restart_check: true,
      }),
      "utf8",
    );
    const loaded = loadRuntimeConfigV1(repo, `./${DEFAULT_RUNTIME_CONFIG_PATH}`);
    expect(loaded.kind).toBe("ok");

    writeFileSync(
      join(repo, "minimal.json"),
      JSON.stringify({ version: 1, command: ["node", "-v"], probes: [{ url: "http://127.0.0.1:4311/min" }] }),
      "utf8",
    );
    const minLoaded = loadRuntimeConfigV1(repo, "minimal.json");
    expect(minLoaded.kind === "ok" && minLoaded.config.probes?.[0]?.id).toBe("probe-1");
  });

  it("executes loopback HTTP probes safely without following redirects", async () => {
    const srv = await startLoopbackServer((req, res) => {
      if (req.url === "/ok") {
        res.statusCode = 200;
        res.end("service ok");
      } else if (req.url === "/redirect") {
        res.statusCode = 302;
        res.setHeader("Location", "http://169.254.169.254/");
        res.end();
      } else if (req.url === "/slow") {
        setTimeout(() => {
          res.statusCode = 200;
          res.end("ok");
        }, 60);
      } else {
        res.statusCode = 500;
        res.end("boom");
      }
    });

    const pass = await executeHttpProbeV1({ id: "ok", url: `${srv.url}/ok`, expected_substring: "ok", max_latency_ms: 2000 });
    expect(pass).toMatchObject({ status: "PASS", reason_code: "PROBE_PASSED", http_status: 200 });

    const redir = await executeHttpProbeV1({ url: `${srv.url}/redirect` });
    expect(redir).toMatchObject({ status: "FAIL", reason_code: "REDIRECT_BLOCKED", http_status: 302 });

    const statusErr = await executeHttpProbeV1({ id: "err", url: `${srv.url}/err` });
    expect(statusErr).toMatchObject({ status: "FAIL", reason_code: "HTTP_STATUS_MISMATCH", http_status: 500 });

    const bodyMismatch = await executeHttpProbeV1({ id: "sub", url: `${srv.url}/ok`, expected_substring: "missing" });
    expect(bodyMismatch).toMatchObject({ status: "FAIL", reason_code: "RESPONSE_MISMATCH" });

    const slow = await executeHttpProbeV1({ id: "slow", url: `${srv.url}/slow`, max_latency_ms: 1 });
    expect(slow).toMatchObject({ status: "FAIL", reason_code: "LATENCY_EXCEEDED" });

    const ac = new AbortController();
    ac.abort();
    const aborted = await executeHttpProbeV1({ id: "aborted", url: `${srv.url}/ok` }, globalThis.fetch, ac.signal);
    expect(aborted).toMatchObject({ status: "FAIL", reason_code: "PROBE_ERROR" });

    const midAc = new AbortController();
    setTimeout(() => midAc.abort(), 10);
    const midAborted = await executeHttpProbeV1({ id: "mid", url: `${srv.url}/slow` }, globalThis.fetch, midAc.signal);
    expect(midAborted).toMatchObject({ status: "FAIL", reason_code: "PROBE_ERROR" });

    const nonErrThrow = await executeHttpProbeV1(
      { id: "str", url: `${srv.url}/ok` },
      (() => Promise.reject("raw failure")) as unknown as typeof fetch,
    );
    expect(nonErrThrow).toMatchObject({ status: "FAIL", reason_code: "PROBE_ERROR", detail: "probe request failed" });
  });

  it("enforces admission, run locks, real child-process readiness/restart checks, CAS evidence, and drift exits", async () => {
    const repo = makeGitRepo("ascout-rt-full-");

    // 1. Missing default config -> INCOMPLETE (NO_RUNTIME_CONFIG exit 4), missing explicit --config -> exit 2, broken JSON -> exit 2
    const missJson = capturedStreams();
    expect(await runRuntimeCommandV1(repo, parseRuntimeCliArgsV1(["--format", "json"]), missJson.streams)).toBe(4);
    expect(JSON.parse(missJson.stdout.join("")).reason_code).toBe("NO_RUNTIME_CONFIG");

    const missTerm = capturedStreams();
    expect(await runRuntimeCommandV1(repo, parseRuntimeCliArgsV1([]), missTerm.streams)).toBe(4);
    expect(missTerm.stderr.join("")).toContain("NO_RUNTIME_CONFIG");

    const explicitMiss = capturedStreams();
    expect(await runRuntimeCommandV1(repo, parseRuntimeCliArgsV1(["--config", "missing.json"]), explicitMiss.streams)).toBe(2);

    writeFileSync(join(repo, "bad.json"), "{bad", "utf8");
    const badCfg = capturedStreams();
    expect(await runRuntimeCommandV1(repo, parseRuntimeCliArgsV1(["--config", "bad.json"]), badCfg.streams)).toBe(2);

    // 2. Changed command surface refused unless --allow-changed-command-surface
    writeFileSync(
      join(repo, "tools-app.mjs"),
      [
        "console.log('SECRET_VAL_RUNTIME_1234 ' + 'x'.repeat(2100));",
        "if (process.argv.includes('--fail')) process.exit(1);",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(repo, DEFAULT_RUNTIME_CONFIG_PATH),
      JSON.stringify({
        version: 1,
        command: [process.execPath, "tools-app.mjs"],
        error_patterns: ["FATAL_ERR"],
        expected_exit_code: 0,
      }),
      "utf8",
    );

    const refused = capturedStreams();
    expect(await runRuntimeCommandV1(repo, parseRuntimeCliArgsV1([]), refused.streams)).toBe(2);
    expect(refused.stderr.join("")).toContain("command_surface_changed");

    // Override allows uncommitted config; --clean-env strips GITHUB_TOKEN from child while parent secret is still redacted!
    const prevSecret = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "SECRET_VAL_RUNTIME_1234";
    try {
      const recorded = capturedStreams();
      const recCode = await runRuntimeCommandV1(
        repo,
        parseRuntimeCliArgsV1(["--allow-changed-command-surface", "--clean-env", "--record", "--format", "json"]),
        recorded.streams,
        { sampleProcessMetrics: () => ({ rss_bytes: 1024, cpu_user_us: 10, cpu_system_us: 5, source: "sampled" }) },
      );
      expect(recCode).toBe(0);
      const parsedReport = JSON.parse(recorded.stdout.join(""));
      expect(parsedReport.stdout_preview).not.toContain("SECRET_VAL_RUNTIME_1234");
      expect(parsedReport.stdout_preview.length).toBeLessThanOrEqual(2048);
      expect(parsedReport.evidence_id).toBeTruthy();
      expect(verifyEvidenceV1(repo, "all").status).toBe("CONTENT_INTEGRITY_VERIFIED");
      expect(renderRuntimeReportTerminalV1(parsedReport)).toContain("evidence:");
    } finally {
      if (prevSecret === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevSecret;
    }

    // Commit config so normal execution works via runCli without --allow-changed-command-surface
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "add runtime config"]);

    const origCwd = process.cwd();
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const errWriteSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      process.chdir(repo);
      expect(await runCli(["runtime", "--format", "json"])).toBe(0);
      expect(await runCli(["runtime"])).toBe(0);
    } finally {
      process.chdir(origCwd);
      outSpy.mockRestore();
      errWriteSpy.mockRestore();
      errSpy.mockRestore();
    }

    // Repo-relative executable path in command[0] enters authority surface check
    const relScriptRes = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["./tools-app.mjs"] },
      { executeProcess: async () => fakeProcessResult({ exit_code: 0 }) },
    );
    expect(relScriptRes.kind === "report" && relScriptRes.report.exit_code).toBe(0);

    // Command outside repo refused
    const extRes = await runRuntimeSuiteV1(repo, DEFAULT_RUNTIME_CONFIG_PATH, {
      version: 1,
      command: ["../../outside/evil.js"],
    });
    expect(extRes).toMatchObject({ kind: "refused", reason_code: "COMMAND_OUTSIDE_REPO" });

    // Lock contention refused cleanly
    const heldLock = await acquireRunLock(repo);
    try {
      const lockRefused = await runRuntimeSuiteV1(repo, DEFAULT_RUNTIME_CONFIG_PATH, {
        version: 1,
        command: ["node", "-v"],
      });
      expect(lockRefused).toMatchObject({ kind: "refused", reason_code: "RUN_LOCK_HELD" });
    } finally {
      await heldLock.release();
    }

    // Real spawned HTTP server child process with readiness_url, HTTP probes, and restart_check: true
    const port = await allocateEphemeralPort();
    writeFileSync(
      join(repo, "srv.mjs"),
      [
        "import { createServer } from 'node:http';",
        `const port = ${port};`,
        "const server = createServer((req, res) => {",
        "  if (req.url === '/health') { res.end('healthy'); }",
        "  else { res.statusCode = 404; res.end('missing'); }",
        "});",
        "server.listen(port, '127.0.0.1');",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(repo, DEFAULT_RUNTIME_CONFIG_PATH),
      JSON.stringify({
        version: 1,
        command: [process.execPath, "srv.mjs"],
        readiness_url: `http://127.0.0.1:${port}/health`,
        startup_timeout_ms: 8000,
        timeout_ms: 15000,
        probes: [{ id: "health", url: `http://127.0.0.1:${port}/health`, expected_substring: "healthy", max_latency_ms: 5000 }],
        error_patterns: ["UNCAUGHT"],
        restart_check: true,
      }),
      "utf8",
    );
    git(repo, ["add", "."]);
    git(repo, ["commit", "-q", "-m", "add real server config"]);

    const realServerRes = await runRuntimeCommandV1(
      repo,
      parseRuntimeCliArgsV1(["--format", "terminal"]),
      capturedStreams().streams,
    );
    expect(realServerRes).toBe(0);
  });

  it("handles finite/server error branches, log patterns, restart failures, and source drift cleanly", async () => {
    const repo = makeGitRepo("ascout-rt-edge-");
    const srv = await startLoopbackServer((req, res) => {
      if (req.url === "/fail") {
        res.statusCode = 500;
        res.end("err");
      } else {
        res.statusCode = 200;
        res.end("ok");
      }
    });

    // Finite process incomplete, wrong exit, log error pattern
    const inc = await runRuntimeSuiteV1(repo, DEFAULT_RUNTIME_CONFIG_PATH, { version: 1, command: ["node", "-v"] }, {
      executeProcess: async () => fakeProcessResult({ outcome: "timed_out", exit_code: null, timed_out: true }),
    });
    expect(inc.kind === "report" && inc.report.exit_code).toBe(4);

    const mismatch = await runRuntimeSuiteV1(repo, DEFAULT_RUNTIME_CONFIG_PATH, { version: 1, command: ["node", "-v"] }, {
      executeProcess: async () => fakeProcessResult({ exit_code: 1 }),
    });
    expect(mismatch.kind === "report" && mismatch.report.reason_code).toBe("EXIT_CODE_MISMATCH");

    const pat = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["node", "-v"], error_patterns: ["FATAL"] },
      { executeProcess: async () => fakeProcessResult({ stdoutText: "FATAL: crash" }) },
    );
    expect(pat.kind === "report" && pat.report.reason_code).toBe("LOG_ERROR_PATTERN");

    // Readiness failure modes: early exit, spawn error, timeout, failed probe, server log pattern, cleanup incomplete
    const earlyExit = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["node", "-v"], readiness_url: `${srv.url}/fail`, startup_timeout_ms: 500 },
      { executeProcess: async () => fakeProcessResult({ exit_code: 1 }) },
    );
    expect(earlyExit.kind === "report" && earlyExit.report.reason_code).toBe("STARTUP_EXITED_EARLY");

    const spawnErr = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["node", "-v"], readiness_url: `${srv.url}/fail`, startup_timeout_ms: 500 },
      { executeProcess: async () => fakeProcessResult({ outcome: "error", exit_code: null }) },
    );
    expect(spawnErr.kind === "report" && spawnErr.report.exit_code).toBe(4);

    const readyTimeout = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["node", "-v"], readiness_url: `${srv.url}/fail`, startup_timeout_ms: 40 },
      {
        executeProcess: (req) =>
          new Promise<ProcessRunResult>((resolveProc) => {
            req.signal?.addEventListener("abort", () => resolveProc(fakeProcessResult({ outcome: "cancelled", exit_code: null })), {
              once: true,
            });
          }),
      },
    );
    expect(readyTimeout.kind === "report" && readyTimeout.report.reason_code).toBe("READINESS_TIMEOUT");

    const waitReadyExec = (req: { readonly signal?: AbortSignal }) =>
      new Promise<ProcessRunResult>((resolveProc) => {
        if (req.signal?.aborted === true) {
          resolveProc(fakeProcessResult({ outcome: "cancelled", exit_code: null }));
          return;
        }
        req.signal?.addEventListener("abort", () => resolveProc(fakeProcessResult({ outcome: "cancelled", exit_code: null })), {
          once: true,
        });
      });

    const probeFail = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      {
        version: 1,
        command: ["node", "-v"],
        readiness_url: `${srv.url}/ok`,
        probes: [{ id: "f", url: `${srv.url}/fail` }],
      },
      { executeProcess: waitReadyExec, signal: new AbortController().signal },
    );
    expect(probeFail.kind === "report" && probeFail.report.reason_code).toBe("HTTP_STATUS_MISMATCH");

    const abortSignal = new AbortController();
    const midCycleAbortRes = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["node", "-v"], readiness_url: `${srv.url}/fail`, startup_timeout_ms: 500 },
      {
        executeProcess: (req) => {
          setTimeout(() => abortSignal.abort(), 10);
          return waitReadyExec(req);
        },
        signal: abortSignal.signal,
      },
    );
    expect(midCycleAbortRes.kind === "report" && midCycleAbortRes.report.reason_code).toBe("RUNTIME_PROCESS_INCOMPLETE");

    const srvLogFail = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["node", "-v"], readiness_url: `${srv.url}/ok`, error_patterns: ["BOOM"] },
      {
        executeProcess: (req) =>
          new Promise<ProcessRunResult>((resolveProc) => {
            req.signal?.addEventListener(
              "abort",
              () => resolveProc(fakeProcessResult({ outcome: "cancelled", exit_code: null, stderrText: "BOOM!" })),
              { once: true },
            );
          }),
      },
    );
    expect(srvLogFail.kind === "report" && srvLogFail.report.reason_code).toBe("LOG_ERROR_PATTERN");

    const badCleanup = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["node", "-v"], readiness_url: `${srv.url}/ok` },
      {
        executeProcess: (req) =>
          new Promise<ProcessRunResult>((resolveProc) => {
            req.signal?.addEventListener(
              "abort",
              () => resolveProc(fakeProcessResult({ outcome: "cancelled", exit_code: null, cleanup_complete: false })),
              { once: true },
            );
          }),
      },
    );
    expect(badCleanup.kind === "report" && badCleanup.report.reason_code).toBe("CLEANUP_INCOMPLETE");

    // Restart check failure (both FINDINGS and INCOMPLETE on second cycle)
    let cycle = 0;
    const restartFail = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["node", "-v"], restart_check: true },
      {
        executeProcess: async () => {
          cycle += 1;
          return cycle === 1 ? fakeProcessResult({ exit_code: 0 }) : fakeProcessResult({ exit_code: 1 });
        },
      },
    );
    expect(restartFail.kind === "report" && restartFail.report.reason_code).toBe("RESTART_CHECK_FAILED");
    expect(restartFail.kind === "report" && renderRuntimeReportTerminalV1(restartFail.report)).toContain("restart check: FAIL");

    let cycle2 = 0;
    const restartInc = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["node", "-v"], restart_check: true },
      {
        executeProcess: async () => {
          cycle2 += 1;
          return cycle2 === 1 ? fakeProcessResult({ exit_code: 0 }) : fakeProcessResult({ outcome: "error", exit_code: null });
        },
      },
    );
    expect(restartInc.kind === "report" && restartInc.report.exit_code).toBe(4);

    // Source drift mid-execution -> exit 3
    const actualSource = composeSourceState(repo);
    let sourceCalls = 0;
    const drifted = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["node", "-v"] },
      {
        executeProcess: async () => fakeProcessResult({ exit_code: 0 }),
        readSourceState: () => {
          sourceCalls += 1;
          return sourceCalls === 1 ? actualSource : { ...actualSource, tree_digest: "f".repeat(64) };
        },
      },
    );
    expect(drifted.kind === "report" && drifted.report.exit_code).toBe(3);

    // Pre-aborted signal before readiness loop + non-Error run-lock fault propagation
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedReady = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      { version: 1, command: ["node", "-v"], readiness_url: `${srv.url}/ok`, startup_timeout_ms: 500 },
      { executeProcess: waitReadyExec, signal: preAborted.signal },
    );
    expect(abortedReady.kind === "report" && abortedReady.report.reason_code).toBe("ABORTED");
    expect(abortedReady.kind === "report" && abortedReady.report.exit_code).toBe(4);
  });

  it("redacts secret markers and local paths from runtime logs, probe errors, and CLI faults while binding --record to pre-run source", async () => {
    const repo = makeGitRepo("ascout-rt-redact-");
    const nonGit = makeTempDir("ascout-rt-nongit-");
    const bearerTok = ["Bearer ", "secret_", "alpha_9876543210"].join("");
    const ghpTok = ["ghp", "_", "1234567890abcdef", "1234567890abcdef1234"].join("");

    // Non-git runtime invocation with config present enters runRuntimeSuiteV1 -> refuseUnsupportedRepository -> catch -> exit 2
    writeFileSync(
      join(nonGit, DEFAULT_RUNTIME_CONFIG_PATH),
      JSON.stringify({ version: 1, command: [process.execPath, "-v"] }),
      "utf8",
    );
    const errStreams = capturedStreams();
    expect(
      await runRuntimeCommandV1(nonGit, parseRuntimeCliArgsV1(["--format", "json"]), errStreams.streams),
    ).toBe(2);
    expect(errStreams.stderr.join("")).toContain("ascout runtime:");
    expect(errStreams.stderr.join("")).not.toContain(nonGit);

    // Explicit missing --config path containing secret marker -> sanitized stderr exit 2
    const missCfgStreams = capturedStreams();
    expect(
      await runRuntimeCommandV1(
        repo,
        parseRuntimeCliArgsV1(["--config", `missing-${bearerTok}.json`]),
        missCfgStreams.streams,
      ),
    ).toBe(2);
    expect(missCfgStreams.stderr.join("")).not.toContain("alpha_9876543210");

    // Malformed config path containing secret marker -> sanitized stderr exit 2
    const badCfgStreams = capturedStreams();
    expect(
      await runRuntimeCommandV1(
        repo,
        parseRuntimeCliArgsV1(["--config", `/abs/${bearerTok}/cfg.json`]),
        badCfgStreams.streams,
      ),
    ).toBe(2);
    expect(badCfgStreams.stderr.join("")).not.toContain("alpha_9876543210");

    // Probe error Error rejection with Bearer token & repo path -> redacted in probe.detail
    const envSecret = "MY_RUNTIME_PROBE_SECRET_XYZ";
    const redProbe = await executeHttpProbeV1(
      { id: "sec", url: "http://127.0.0.1:4321/health" },
      async () => {
        throw new Error(`connect failed at ${repo} using ${bearerTok} ${envSecret} and ${ghpTok}`);
      },
      undefined,
      { repoRoot: repo, secrets: [envSecret] },
    );
    expect(redProbe.status).toBe("FAIL");
    expect(redProbe.detail).not.toContain(repo);
    expect(redProbe.detail).not.toContain("alpha_9876543210");
    expect(redProbe.detail).not.toContain(envSecret);
    expect(redProbe.detail).not.toContain("1234567890abcdef1234");

    // Omitted probe.id falls back to query-stripped sanitized URL with secrets redacted in both id and url
    const redUrlProbe = await executeHttpProbeV1(
      { url: `http://127.0.0.1:4321/cb/${envSecret}?auth=${encodeURIComponent(bearerTok)}&k=${envSecret}` },
      async () => new Response("ok", { status: 200 }),
      undefined,
      { repoRoot: repo, secrets: [envSecret] },
    );
    expect(redUrlProbe.id).not.toContain(envSecret);
    expect(redUrlProbe.url).not.toContain(envSecret);
    expect(redUrlProbe.id).not.toContain("alpha_9876543210");
    expect(redUrlProbe.url).not.toContain("auth=");

    // Scoped deadline stays active across response body streaming (mid-body stall -> PROBE_ERROR)
    const bodyStallProbe = await executeHttpProbeV1(
      { id: "stall", url: "http://127.0.0.1:4321/stall", expected_substring: "ok", timeout_ms: 40 },
      async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener(
              "abort",
              () => controller.error(new Error("body stream timed out")),
              { once: true },
            );
          },
        });
        return new Response(stream, { status: 200 });
      },
    );
    expect(bodyStallProbe).toMatchObject({ status: "FAIL", reason_code: "PROBE_ERROR" });

    // ExecuteHttpProbeV1 rejects non-loopback URL, handles null body, and truncates oversized bodies
    const badUrlProbe = await executeHttpProbeV1({ id: "bad", url: "https://evil.example/health" });
    expect(badUrlProbe).toMatchObject({ status: "FAIL", reason_code: "PROBE_ERROR" });

    const nullBodyProbe = await executeHttpProbeV1(
      { id: "empty", url: "http://127.0.0.1:4321/empty", expected_substring: "needle" },
      async () => new Response(null, { status: 200 }),
    );
    expect(nullBodyProbe).toMatchObject({ status: "FAIL", reason_code: "RESPONSE_MISMATCH" });

    const bigBodyProbe = await executeHttpProbeV1(
      { id: "big", url: "http://127.0.0.1:4321/big", expected_substring: "never-found" },
      async () => new Response("x".repeat(70 * 1024), { status: 200 }),
    );
    expect(bigBodyProbe).toMatchObject({ status: "FAIL", reason_code: "RESPONSE_MISMATCH" });

    // Body cancel rejection during probe teardown is swallowed safely
    const cancelFaultProbe = await executeHttpProbeV1(
      { id: "cancel-fault", url: "http://127.0.0.1:4321/ok" },
      async () => ({
        status: 200,
        body: { cancel: async () => { throw new Error("cancel boom"); } } as unknown as ReadableStream<Uint8Array>,
      } as Response),
    );
    expect(cancelFaultProbe.status).toBe("PASS");

    // Child stdout/stderr containing repoRoot and secret marker + --record binds to pre-run source identity
    const srv = await startLoopbackServer((_req, res) => {
      res.statusCode = 200;
      res.end("ok");
    });
    const out = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      {
        version: 1,
        command: [process.execPath, "-e", `console.log(process.argv[1]);`],
        probes: [{ id: "health", url: `${srv.url}/ok`, expected_status: 200 }],
      },
      {
        record: true,
        executeProcess: async () =>
          fakeProcessResult({
            exit_code: 0,
            stdoutText: `log path=${repo}/src \u001b[31mred\u001b[0m\u0085\u202ebidi ${bearerTok}`,
            stderrText: `warn token=${ghpTok}`,
          }),
      },
    );
    expect(out.kind).toBe("report");
    if (out.kind === "report") {
      expect(out.report.stdout_preview).not.toContain(repo);
      expect(out.report.stdout_preview).not.toContain("alpha_9876543210");
      expect(out.report.stdout_preview).not.toContain("\u001b[31m");
      expect(out.report.stdout_preview).not.toContain("\u0085");
      expect(out.report.stdout_preview).not.toContain("\u202e");
      expect(out.report.stderr_preview).not.toContain("1234567890abcdef1234");
      expect(out.report.evidence_id).toBeTruthy();
      expect(verifyEvidenceV1(repo, "all").status).toBe("CONTENT_INTEGRITY_VERIFIED");
    }

    // Secrets & repo paths embedded in LOG_ERROR_PATTERN / matched_error_patterns are redacted
    const secretPatternRun = await runRuntimeSuiteV1(
      repo,
      DEFAULT_RUNTIME_CONFIG_PATH,
      {
        version: 1,
        command: ["node", "-v"],
        error_patterns: [`ERR ${repo} ${envSecret} ${bearerTok}`],
      },
      {
        taskEnvironment: { GH_TOKEN: envSecret },
        executeProcess: async () =>
          fakeProcessResult({
            exit_code: 0,
            stdoutText: `ERR ${repo} ${envSecret} ${bearerTok}`,
          }),
      },
    );
    expect(secretPatternRun.kind).toBe("report");
    if (secretPatternRun.kind === "report") {
      expect(secretPatternRun.report.reason_code).toBe("LOG_ERROR_PATTERN");
      expect(secretPatternRun.report.reason_text).not.toContain(repo);
      expect(secretPatternRun.report.reason_text).not.toContain(envSecret);
      expect(secretPatternRun.report.reason_text).not.toContain("alpha_9876543210");
      expect(secretPatternRun.report.matched_error_patterns.join(" ")).not.toContain(envSecret);
    }
  });

  it("enforces A09 containment, Principle IV ignored paths, post-readiness crash failure, and cleanup guards", async () => {
    const repo = makeGitRepo("ascout-rt-a09-");
    const outsideDir = makeTempDir("ascout-rt-outside-");
    const dirSymType = process.platform === "win32" ? "junction" : "dir";

    // Subdirectory CLI invocation refused with exit 2 even without config file
    const subDir = join(repo, "nested-sub");
    mkdirSync(subDir, { recursive: true });
    const subStreams = capturedStreams();
    expect(await runRuntimeCommandV1(subDir, parseRuntimeCliArgsV1([]), subStreams.streams)).toBe(2);
    expect(subStreams.stderr.join("")).toContain("ascout runtime:");

    // Case-insensitive .ASCOUT/, .git/, ./<drive>: bypass, traversal, and junction containment checks (loadRuntimeConfigV1 + runRuntimeSuiteV1)
    expect(loadRuntimeConfigV1(repo, ".ASCOUT/runtime.json").kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, ".git/config").kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, "C:ascout.runtime.json").kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, "./Z:foo.json").kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, "./C:ascout.runtime.json").kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, "./missing-dir/deep/cfg.json").kind).toBe("missing");

    mkdirSync(join(repo, ".ascout"), { recursive: true });
    writeFileSync(join(repo, ".ascout", "secret-rt.json"), JSON.stringify({ version: 1, command: ["node", "-v"] }), "utf8");
    writeFileSync(join(repo, ".ascout", "cmd.mjs"), "console.log(1);\n", "utf8");
    symlinkSync(join(repo, ".ascout"), join(repo, "junc-ascout"), dirSymType);
    expect(loadRuntimeConfigV1(repo, "junc-ascout/secret-rt.json").kind).toBe("error");
    expect(
      await runRuntimeSuiteV1(repo, "junc-ascout/secret-rt.json", { version: 1, command: ["node", "-v"] }),
    ).toMatchObject({ kind: "refused", reason_code: "INVALID_CONFIG_PATH" });
    expect(
      await runRuntimeSuiteV1(repo, "missing-top.json", { version: 1, command: ["./junc-ascout/cmd.mjs"] }),
    ).toMatchObject({ kind: "refused", reason_code: "COMMAND_OUTSIDE_REPO" });

    writeFileSync(join(outsideDir, "out-cfg.json"), "{}", "utf8");
    writeFileSync(join(outsideDir, "evil.mjs"), "console.log(1);\n", "utf8");
    symlinkSync(outsideDir, join(repo, "junc-out"), dirSymType);
    expect(loadRuntimeConfigV1(repo, "junc-out/out-cfg.json").kind).toBe("error");
    expect(loadRuntimeConfigV1(repo, "junc-out/nested/missing.json").kind).toBe("error");
    expect(
      await runRuntimeSuiteV1(repo, "junc-out/out-cfg.json", { version: 1, command: ["node", "-v"] }),
    ).toMatchObject({ kind: "refused", reason_code: "INVALID_CONFIG_PATH" });
    expect(
      await runRuntimeSuiteV1(repo, "junc-out/missing.json", { version: 1, command: ["node", "-v"] }),
    ).toMatchObject({ kind: "refused", reason_code: "INVALID_CONFIG_PATH" });

    // Dangling directory junction -> error / COMMAND_OUTSIDE_REPO
    const danglingTarget = makeTempDir("ascout-rt-dangling-target-");
    symlinkSync(danglingTarget, join(repo, "dangling-junc"), dirSymType);
    rmSync(danglingTarget, { recursive: true, force: true });
    expect(loadRuntimeConfigV1(repo, "dangling-junc").kind).toBe("error");
    expect(
      await runRuntimeSuiteV1(repo, "missing-top.json", { version: 1, command: ["./dangling-junc"] }),
    ).toMatchObject({ kind: "refused", reason_code: "COMMAND_OUTSIDE_REPO" });

    // Drive-relative & .ascout/ & outside-junction command refusals
    mkdirSync(join(repo, "real-dir"), { recursive: true });
    writeFileSync(join(repo, "real-dir", "rt.json"), JSON.stringify({ version: 1, command: ["node", "-v"] }), "utf8");
    writeFileSync(join(repo, "real-dir", "tool.mjs"), "console.log('ok');\n", "utf8");
    git(repo, ["add", "real-dir/rt.json", "real-dir/tool.mjs"]);
    git(repo, ["commit", "-q", "-m", "commit real-dir"]);
    expect(loadRuntimeConfigV1(repo, "real-dir/missing.json").kind).toBe("missing");

    expect(
      await runRuntimeSuiteV1(repo, ".ASCOUT/secret-rt.json", { version: 1, command: ["node", "-v"] }),
    ).toMatchObject({ kind: "refused", reason_code: "INVALID_CONFIG_PATH" });
    expect(
      await runRuntimeSuiteV1(repo, "real-dir/rt.json", {
        version: 1,
        command: ["node", "-v"],
        readiness_url: "https://evil.example/health",
      }),
    ).toMatchObject({ kind: "refused", reason_code: "INVALID_PROBE_URL" });
    expect(
      await runRuntimeSuiteV1(repo, "real-dir/rt.json", {
        version: 1,
        command: ["node", "-v"],
        probes: [{ url: "https://evil.example/probe" }],
      }),
    ).toMatchObject({ kind: "refused", reason_code: "INVALID_PROBE_URL" });

    // Absolute command[0] containment: .ascout, repo root, external junctions into .ascout/real-dir/dangling, non-existent external abs
    symlinkSync(join(repo, ".ascout"), join(outsideDir, "ext-ascout"), dirSymType);
    symlinkSync(join(repo, "real-dir"), join(outsideDir, "ext-real"), dirSymType);
    const extDeadTarget = makeTempDir("ascout-rt-ext-dead-");
    symlinkSync(extDeadTarget, join(outsideDir, "ext-dangling"), dirSymType);
    rmSync(extDeadTarget, { recursive: true, force: true });

    for (const badCmd of [
      "C:evil.js",
      "./Z:evil.js",
      "./C:evil.js",
      "./.ascout/evil.js",
      "./.git/hooks/pre-commit",
      "./junc-out/evil.mjs",
      "../outside/evil.mjs",
      repo,
      join(repo, ".ascout", "cmd.mjs"),
      join(outsideDir, "ext-ascout", "cmd.mjs"),
      join(outsideDir, "ext-ascout"),
      join(outsideDir, "ext-dangling"),
    ]) {
      expect(
        await runRuntimeSuiteV1(repo, "real-dir/rt.json", { version: 1, command: [badCmd] }),
        `command=${badCmd}`,
      ).toMatchObject({ kind: "refused", reason_code: "COMMAND_OUTSIDE_REPO" });
    }

    // Clean up external/dangling/internal junctions before live composeSourceState calls
    for (const j of ["junc-ascout", "junc-out", "dangling-junc"]) {
      rmSync(join(repo, j), { recursive: true, force: true });
    }

    const baseSource = composeSourceState(repo);

    const absContainedCmd = await runRuntimeSuiteV1(
      repo,
      "real-dir/rt.json",
      { version: 1, command: [join(repo, "real-dir", "tool.mjs")] },
      { readSourceState: () => baseSource, executeProcess: async () => fakeProcessResult({ exit_code: 0 }) },
    );
    expect(absContainedCmd.kind === "report" && absContainedCmd.report.exit_code).toBe(0);

    const extJuncCmd = await runRuntimeSuiteV1(
      repo,
      "real-dir/rt.json",
      { version: 1, command: [join(outsideDir, "ext-real", "tool.mjs")] },
      { readSourceState: () => baseSource, executeProcess: async () => fakeProcessResult({ exit_code: 0 }) },
    );
    expect(extJuncCmd.kind === "report" && extJuncCmd.report.exit_code).toBe(0);

    const missingExtAbs = await runRuntimeSuiteV1(
      repo,
      "real-dir/rt.json",
      { version: 1, command: [join(outsideDir, "missing-external-tool")] },
      { readSourceState: () => baseSource, executeProcess: async () => fakeProcessResult({ exit_code: 0 }) },
    );
    expect(missingExtAbs.kind === "report" && missingExtAbs.report.exit_code).toBe(0);

    // Valid in-repo junction -> resolves canonical configPathRel and tracks both lexical & real + symlink ancestor prefixes
    symlinkSync(join(repo, "real-dir"), join(repo, "junc-real"), dirSymType);
    const canonCfg = loadRuntimeConfigV1(repo, "junc-real/rt.json");
    expect(canonCfg.kind === "ok" && canonCfg.configPathRel).toBe("real-dir/rt.json");
    const juncRun = await runRuntimeSuiteV1(
      repo,
      "junc-real/rt.json",
      { version: 1, command: ["./junc-real/tool.mjs"] },
      {
        allowChangedCommandSurface: true,
        readSourceState: () => baseSource,
        executeProcess: async () => fakeProcessResult({ exit_code: 0 }),
      },
    );
    expect(juncRun.kind === "report" && juncRun.report.config_path).toBe("real-dir/rt.json");

    // Pre-aborted signal with readiness_url & rejecting executeProcess avoids unhandledRejection on processDone
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      runRuntimeSuiteV1(
        repo,
        "real-dir/rt.json",
        { version: 1, command: ["node", "-v"], readiness_url: "http://127.0.0.1:4321/h" },
        {
          readSourceState: () => baseSource,
          signal: preAborted.signal,
          executeProcess: async () => {
            throw new Error("early spawn reject");
          },
        },
      ),
    ).rejects.toThrow("early spawn reject");

    rmSync(join(repo, "junc-real"), { recursive: true, force: true });

    // Principle IV: gitignored untracked config & command refused even with allowChangedCommandSurface=true
    writeFileSync(join(repo, ".gitignore"), "ignored-rt.json\n", "utf8");
    writeFileSync(join(repo, "ignored-rt.json"), JSON.stringify({ version: 1, command: ["node", "-v"] }), "utf8");
    expect(
      await runRuntimeSuiteV1(
        repo,
        "ignored-rt.json",
        { version: 1, command: ["node", "-v"] },
        { allowChangedCommandSurface: true },
      ),
    ).toMatchObject({ kind: "refused", reason_code: "authority_file_ignored" });

    // CONFIG_DRIFT check under run.lock (hash mismatch and missing config file)
    expect(
      await runRuntimeSuiteV1(
        repo,
        "real-dir/rt.json",
        { version: 1, command: ["node", "-v"] },
        { configSha256: "0".repeat(64) },
      ),
    ).toMatchObject({ kind: "refused", reason_code: "CONFIG_DRIFT" });
    expect(
      await runRuntimeSuiteV1(
        repo,
        "missing-during-lock.json",
        { version: 1, command: ["node", "-v"] },
        { configSha256: "0".repeat(64) },
      ),
    ).toMatchObject({ kind: "refused", reason_code: "CONFIG_DRIFT" });

    // Missing relative command path is admitted cleanly when allowChangedCommandSurface is unused & not in changed_files
    const missingCmdRun = await runRuntimeSuiteV1(
      repo,
      "real-dir/rt.json",
      { version: 1, command: ["./missing-dir/cmd.mjs"] },
      { readSourceState: () => baseSource, executeProcess: async () => fakeProcessResult({ exit_code: 0 }) },
    );
    expect(missingCmdRun.kind === "report" && missingCmdRun.report.exit_code).toBe(0);

    // Post-readiness crash -> FINDINGS (SERVICE_EXITED_AFTER_READY, exit 1), boundary violation -> FINDINGS (RUNTIME_BOUNDARY_VIOLATION), sampleProcessMetrics throw -> cleanup still runs!
    const srv = await startLoopbackServer((_req, res) => {
      res.statusCode = 200;
      res.end("ok");
    });
    const postCrash = await runRuntimeSuiteV1(
      repo,
      "real-dir/rt.json",
      {
        version: 1,
        command: ["node", "-v"],
        readiness_url: `${srv.url}/health`,
        error_patterns: ["FATAL"],
        probes: [{ url: `${srv.url}/ok` }],
      },
      {
        readSourceState: () => baseSource,
        executeProcess: async () => {
          await new Promise((r) => setTimeout(r, 10));
          return fakeProcessResult({ outcome: "exited", exit_code: null, stderrText: "FATAL crash" });
        },
        fetchFn: async (input) => {
          const url = typeof input === "string" ? input : input.url;
          if (url.endsWith("/ok")) await new Promise((r) => setTimeout(r, 60));
          return new Response("ok", { status: 200 });
        },
      },
    );
    expect(postCrash.kind === "report" && postCrash.report.reason_code).toBe("SERVICE_EXITED_AFTER_READY");
    expect(postCrash.kind === "report" && postCrash.report.matched_error_patterns).toEqual(["FATAL"]);
    expect(postCrash.kind === "report" && postCrash.report.exit_code).toBe(1);

    const failProbeWithPattern = await runRuntimeSuiteV1(
      repo,
      "real-dir/rt.json",
      {
        version: 1,
        command: ["node", "-v"],
        readiness_url: `${srv.url}/health`,
        error_patterns: ["WARN_FAIL"],
        probes: [{ url: `${srv.url}/fail`, expected_status: 200 }],
      },
      {
        readSourceState: () => baseSource,
        executeProcess: async (req) =>
          new Promise((resolveProc) => {
            req.signal!.addEventListener(
              "abort",
              () => resolveProc(fakeProcessResult({ outcome: "cancelled", stderrText: "WARN_FAIL log" })),
              { once: true },
            );
          }),
        fetchFn: async (input) => {
          const url = typeof input === "string" ? input : input.url;
          return new Response("err", { status: url.endsWith("/fail") ? 500 : 200 });
        },
      },
    );
    expect(failProbeWithPattern.kind === "report" && failProbeWithPattern.report.matched_error_patterns).toEqual(["WARN_FAIL"]);
    expect(failProbeWithPattern.kind === "report" && failProbeWithPattern.report.reason_code).toBe("HTTP_STATUS_MISMATCH");

    const treeEscape = await runRuntimeSuiteV1(
      repo,
      "real-dir/rt.json",
      {
        version: 1,
        command: ["node", "-v"],
        readiness_url: `${srv.url}/health`,
        probes: [{ url: `${srv.url}/ok` }],
      },
      {
        readSourceState: () => baseSource,
        executeProcess: async (req) =>
          new Promise((resolveProc) => {
            req.signal!.addEventListener(
              "abort",
              () => resolveProc(fakeProcessResult({ outcome: "tree_escape", cleanup_complete: false })),
              { once: true },
            );
          }),
      },
    );
    expect(treeEscape.kind === "report" && treeEscape.report.reason_code).toBe("RUNTIME_BOUNDARY_VIOLATION");

    let abortedOnThrow = false;
    await expect(
      runRuntimeSuiteV1(
        repo,
        "real-dir/rt.json",
        { version: 1, command: ["node", "-v"], readiness_url: `${srv.url}/health` },
        {
          readSourceState: () => baseSource,
          executeProcess: async (req) =>
            new Promise((_resolveProc, rejectProc) => {
              req.signal!.addEventListener(
                "abort",
                () => {
                  abortedOnThrow = true;
                  rejectProc(new Error("proc teardown reject"));
                },
                { once: true },
              );
            }),
          sampleProcessMetrics: () => {
            throw new Error("metrics boom");
          },
        },
      ),
    ).rejects.toThrow("metrics boom");
    expect(abortedOnThrow).toBe(true);

    // Mid-probe caller abort -> INCOMPLETE (ABORTED exit 4)
    const midProbeAc = new AbortController();
    const midProbeAbort = await runRuntimeSuiteV1(
      repo,
      "real-dir/rt.json",
      {
        version: 1,
        command: ["node", "-v"],
        readiness_url: `${srv.url}/health`,
        probes: [{ url: `${srv.url}/slow` }],
      },
      {
        readSourceState: () => baseSource,
        signal: midProbeAc.signal,
        executeProcess: async (req) =>
          new Promise((resolveProc) => {
            req.signal!.addEventListener(
              "abort",
              () => resolveProc(fakeProcessResult({ outcome: "cancelled" })),
              { once: true },
            );
          }),
        fetchFn: async (input) => {
          const u = typeof input === "string" ? input : input.url;
          if (u.endsWith("/slow")) {
            midProbeAc.abort();
          }
          return new Response("ok", { status: 200 });
        },
      },
    );
    expect(midProbeAbort.kind === "report" && midProbeAbort.report.reason_code).toBe("ABORTED");
    expect(midProbeAbort.kind === "report" && midProbeAbort.report.exit_code).toBe(4);

    // Non-directory .ascout returns RunLockError refusal, and unexpected non-RunLockError rethrows
    rmSync(join(repo, ".ascout"), { recursive: true, force: true });
    writeFileSync(join(repo, ".ascout"), "blocking-file", "utf8");
    expect(
      await runRuntimeSuiteV1(repo, "real-dir/rt.json", { version: 1, command: ["node", "-v"] }),
    ).toMatchObject({ kind: "refused", reason_code: "RUN_LOCK_UNVERIFIABLE" });

    await expect(
      runRuntimeSuiteV1(
        repo,
        "real-dir/rt.json",
        { version: 1, command: ["node", "-v"] },
        { acquireLock: async () => { throw new Error("unexpected lock fault"); } },
      ),
    ).rejects.toThrow("unexpected lock fault");
  }, 120_000);
});
