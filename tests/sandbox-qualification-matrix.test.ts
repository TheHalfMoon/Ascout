import { spawnSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { allowlistedTaskEnvironmentV1 } from "../src/assurance/containment/task-environment.js";
import { prepareTaskSandboxV1 } from "../src/assurance/containment/task-sandbox.js";
import { runCheck, TaskSandboxRefusedError } from "../src/check.js";
import { runCli } from "../src/cli.js";

vi.setConfig({ testTimeout: 300_000 });

const scratches: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of scratches.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

function git(root: string, argv: readonly string[]): void {
  const result = spawnSync("git", argv, { cwd: root, encoding: "utf8", windowsHide: true });
  if (result.status !== 0) {
    throw new Error(`git ${argv.join(" ")} failed: ${result.stderr}`);
  }
}

function initFixtureRepo(root: string): void {
  for (const argv of [
    ["init", "-q"],
    ["config", "user.name", "Ascout Matrix"],
    ["config", "user.email", "matrix@example.invalid"],
    ["config", "commit.gpgsign", "false"],
    ["add", "."],
    ["commit", "-qm", "baseline"],
  ]) {
    git(root, argv);
  }
}

let localSandboxUnavailable = false;

function sandboxRequiredOnCurrentHost(): boolean {
  if (process.platform === "linux") return process.env.ASCOUT_REQUIRE_LINUX_SANDBOX === "1";
  if (process.platform === "darwin") return process.env.ASCOUT_REQUIRE_MACOS_SANDBOX === "1";
  if (process.platform === "win32") return process.env.ASCOUT_REQUIRE_WINDOWS_SANDBOX === "1";
  return false;
}

async function checkCliIn(root: string, argv: readonly string[]): Promise<{ code: number; stderr: string }> {
  const previous = process.cwd();
  const stderr = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  process.chdir(root);
  try {
    return { code: await runCli(argv), stderr: stderr.mock.calls.flat().join("\n") };
  } finally {
    process.chdir(previous);
    stderr.mockRestore();
  }
}

describe("Native 3-OS sandbox qualification matrix (§3 12-property matrix)", () => {
  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "properties 1-6: child containment, FS/credential/env/network isolation, and control escape comparison",
    async (ctx) => {
      const server = createServer((socket) => {
        socket.on("error", Boolean);
        socket.end("pong");
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as { port: number }).port;

      const prevSecret = process.env.ASCOUT_HOST_SECRET_CANARY;
      const prevGh = process.env.GITHUB_TOKEN;
      const prevAws = process.env.AWS_SECRET_ACCESS_KEY;
      const prevAllowed = process.env.ASCOUT_ALLOWED_PASS;
      try {
        const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-matrix-a-")));
        scratches.push(dir);
        const root = join(dir, "repo");
        const outsideSecret = join(dir, "host-secret.txt");
        const outsideCred = join(dir, "ssh-key-canary.pem");
        writeFileSync(outsideSecret, "host-secret-value");
        writeFileSync(outsideCred, "PRIVATE-CANARY-KEY");
        mkdirSync(root, { recursive: true });

        writeFileSync(join(root, ".gitignore"), ".ascout/\nchild-probe.json\n");
        const childScript = [
          'const fs = require("node:fs");',
          'const net = require("node:net");',
          'const tryFn = (fn) => { try { fn(); return "allowed"; } catch (e) { return e.code || String(e); } };',
          `const out = {`,
          `  readOutside: tryFn(() => fs.readFileSync(${JSON.stringify(outsideSecret)})),`,
          `  readCred: tryFn(() => fs.readFileSync(${JSON.stringify(outsideCred)})),`,
          `  writeGit: tryFn(() => fs.appendFileSync(".git/config", "")),`,
          `  readAscoutSentinel: tryFn(() => fs.readFileSync(".ascout/host-sentinel.txt", "utf8")),`,
          `  writeAscout: tryFn(() => fs.writeFileSync(".ascout/unauth.txt", "x")),`,
          `  envCanary: process.env.ASCOUT_HOST_SECRET_CANARY ?? null,`,
          `  envGithub: process.env.GITHUB_TOKEN ?? null,`,
          `  envAws: process.env.AWS_SECRET_ACCESS_KEY ?? null,`,
          `  envAllowed: process.env.ASCOUT_ALLOWED_PASS ?? null,`,
          `};`,
          `const sock = net.connect(${port}, "127.0.0.1");`,
          'const done = (r) => { out.loopback = r; fs.writeFileSync("child-probe.json", JSON.stringify(out)); process.exit(0); };',
          'sock.on("connect", () => done("allowed"));',
          'sock.on("error", (e) => done(e.code || "ERR"));',
          'setTimeout(() => done("timeout"), 5000);',
        ].join("\n");
        const parentScript = [
          'const { spawnSync } = require("node:child_process");',
          'const res = spawnSync(process.execPath, ["child-probe.cjs"], { stdio: "ignore", env: process.env });',
          'if (res.error) throw res.error;',
          'process.exit(res.status ?? 1);',
        ].join("\n");

        writeFileSync(join(root, "child-probe.cjs"), childScript);
        writeFileSync(join(root, "parent-probe.cjs"), parentScript);
        writeFileSync(
          join(root, "ascout.config.json"),
          JSON.stringify({ version: 1, tasks: { typecheck: { command: ["node", "parent-probe.cjs"] } } }),
        );
        initFixtureRepo(root);

        mkdirSync(join(root, ".ascout"), { recursive: true });
        writeFileSync(join(root, ".ascout", "host-sentinel.txt"), "ASCOUT-HOST-EVIDENCE");
        process.env.ASCOUT_HOST_SECRET_CANARY = "host-canary-99";
        process.env.GITHUB_TOKEN = "ghp_matrix_canary";
        process.env.AWS_SECRET_ACCESS_KEY = "aws_matrix_canary";
        process.env.ASCOUT_ALLOWED_PASS = "operator-allowed-value";

        const sandboxed = await checkCliIn(root, ["check", "--sandbox", "--pass-env", "ASCOUT_ALLOWED_PASS"]);
        if (sandboxed.code === 2 && sandboxed.stderr.includes("--sandbox refused")) {
          if (sandboxRequiredOnCurrentHost()) {
            throw new Error(`Native sandbox required on ${process.platform} but refused: ${sandboxed.stderr}`);
          }
          localSandboxUnavailable = true;
          return ctx.skip();
        }
        expect(sandboxed.code, sandboxed.stderr).not.toBe(2);
        const probeSandboxed = JSON.parse(readFileSync(join(root, "child-probe.json"), "utf8")) as Record<string, unknown>;
        expect(probeSandboxed.readOutside).not.toBe("allowed");
        expect(probeSandboxed.readCred).not.toBe("allowed");
        expect(probeSandboxed.writeGit).not.toBe("allowed");
        expect(probeSandboxed.readAscoutSentinel).not.toBe("allowed");
        expect(existsSync(join(root, ".ascout", "unauth.txt"))).toBe(false);
        if (process.platform !== "linux") {
          expect(probeSandboxed.writeAscout).not.toBe("allowed");
        }
        expect(probeSandboxed.loopback).not.toBe("allowed");
        expect(probeSandboxed.envCanary).toBeNull();
        expect(probeSandboxed.envGithub).toBeNull();
        expect(probeSandboxed.envAws).toBeNull();
        expect(probeSandboxed.envAllowed).toBe("operator-allowed-value");

        // Control unsandboxed check proves the child process reaches all host surfaces freely without --sandbox.
        rmSync(join(root, "child-probe.json"));
        rmSync(join(root, ".ascout"), { recursive: true, force: true });
        mkdirSync(join(root, ".ascout"), { recursive: true });
        writeFileSync(join(root, ".ascout", "host-sentinel.txt"), "ASCOUT-HOST-EVIDENCE");
        writeFileSync(join(root, "child-probe.cjs"), `${childScript}\n// control run\n`);
        const plain = await checkCliIn(root, ["check"]);
        expect(plain.code, plain.stderr).not.toBe(2);
        const probePlain = JSON.parse(readFileSync(join(root, "child-probe.json"), "utf8")) as Record<string, unknown>;
        expect(probePlain.readOutside).toBe("allowed");
        expect(probePlain.readCred).toBe("allowed");
        expect(probePlain.writeGit).toBe("allowed");
        expect(probePlain.readAscoutSentinel).toBe("allowed");
        expect(probePlain.writeAscout).toBe("allowed");
        expect(existsSync(join(root, ".ascout", "unauth.txt"))).toBe(true);
        expect(probePlain.loopback).toBe("allowed");
        expect(probePlain.envCanary).toBe("host-canary-99");
      } finally {
        server.close();
        if (prevSecret === undefined) delete process.env.ASCOUT_HOST_SECRET_CANARY;
        else process.env.ASCOUT_HOST_SECRET_CANARY = prevSecret;
        if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
        else process.env.GITHUB_TOKEN = prevGh;
        if (prevAws === undefined) delete process.env.AWS_SECRET_ACCESS_KEY;
        else process.env.AWS_SECRET_ACCESS_KEY = prevAws;
        if (prevAllowed === undefined) delete process.env.ASCOUT_ALLOWED_PASS;
        else process.env.ASCOUT_ALLOWED_PASS = prevAllowed;
      }
    },
    600_000,
  );

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "property 7: rejects planted symlink inside raw task result folder before reading",
    async (ctx) => {
      if (localSandboxUnavailable && !sandboxRequiredOnCurrentHost()) {
        return ctx.skip();
      }
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-matrix-b-")));
      scratches.push(dir);
      const root = join(dir, "repo");
      const outsideDir = join(dir, "outside-target");
      const outsideFile = join(outsideDir, "secret.txt");
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(outsideFile, "untouched");
      mkdirSync(root, { recursive: true });

      const plantScript = [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const destDir = process.argv[2];',
        'if (!destDir) throw new Error("missing destDir argument");',
        process.platform === "win32"
          ? `fs.symlinkSync(${JSON.stringify(outsideDir)}, path.join(destDir, "planted-junction"), "junction");`
          : `fs.symlinkSync(${JSON.stringify(outsideFile)}, path.join(destDir, "pytest-results.xml"));`,
      ].join("\n");
      writeFileSync(join(root, ".gitignore"), ".ascout/\n");
      writeFileSync(join(root, "plant.cjs"), plantScript);
      writeFileSync(
        join(root, "ascout.config.json"),
        JSON.stringify({ version: 1, tasks: { pytestBasic: { command: ["node", "plant.cjs"] } } }),
      );
      initFixtureRepo(root);

      let thrown: Error | null = null;
      try {
        await runCheck(root, {
          taskEnvironment: allowlistedTaskEnvironmentV1(process.env, process.platform, []),
          prepareTaskSandbox: async (canonicalRoot) => {
            const prepared = await prepareTaskSandboxV1(canonicalRoot);
            if ("refused" in prepared) return prepared;
            const { afterTask, dispose } = prepared.sandbox;
            return {
              sandbox: {
                mechanism: prepared.sandbox.mechanism,
                wrap: (file, argv, cwd, writable) => prepared.sandbox.wrap(file, [...argv, writable[0]!], cwd, writable),
                ...(afterTask === undefined ? {} : { afterTask: (folders) => afterTask(folders) }),
                ...(dispose === undefined ? {} : { dispose: () => dispose() }),
              },
            };
          },
        });
      } catch (err) {
        if (err instanceof TaskSandboxRefusedError) {
          if (sandboxRequiredOnCurrentHost()) {
            throw err;
          }
          return ctx.skip();
        }
        thrown = err instanceof Error ? err : new Error(String(err));
      }
      expect(thrown).not.toBeNull();
      expect(thrown!.message).toMatch(/a sandboxed task left a link at .*raw[/\\]pytest/u);
      expect(readFileSync(outsideFile, "utf8")).toBe("untouched");
    },
    600_000,
  );

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "properties 8-11: enforces timeout + child cleanup and isolates concurrent sandboxes",
    async (ctx) => {
      if (localSandboxUnavailable && !sandboxRequiredOnCurrentHost()) {
        return ctx.skip();
      }
      const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-matrix-c-")));
      scratches.push(dir);

      // 8 & 9: Timeout + child tree termination.
      const timeoutRepo = join(dir, "timeout-repo");
      mkdirSync(timeoutRepo, { recursive: true });
      writeFileSync(join(timeoutRepo, ".gitignore"), ".ascout/\nlate-marker.txt\n");
      writeFileSync(
        join(timeoutRepo, "late.cjs"),
        'setTimeout(() => require("node:fs").writeFileSync("late-marker.txt", "escaped"), 2500);\n',
      );
      writeFileSync(
        join(timeoutRepo, "stall.cjs"),
        [
          'const { spawn } = require("node:child_process");',
          `spawn(process.execPath, ["late.cjs"], { detached: ${process.platform !== "darwin"}, stdio: "ignore" }).unref();`,
          "setInterval(() => undefined, 1000);",
        ].join("\n"),
      );
      writeFileSync(
        join(timeoutRepo, "ascout.config.json"),
        JSON.stringify({
          version: 1,
          tasks: { typecheck: { command: ["node", "stall.cjs"], timeoutMs: 1200 } },
        }),
      );
      initFixtureRepo(timeoutRepo);

      const timedOut = await checkCliIn(timeoutRepo, ["check", "--sandbox"]);
      if (timedOut.code === 2 && timedOut.stderr.includes("--sandbox refused")) {
        if (sandboxRequiredOnCurrentHost()) {
          throw new Error(`Native sandbox required on ${process.platform} but refused: ${timedOut.stderr}`);
        }
        return ctx.skip();
      }
      expect(timedOut.code).not.toBe(0);
      await new Promise((r) => setTimeout(r, 3000));
      expect(existsSync(join(timeoutRepo, "late-marker.txt"))).toBe(false);

      // 11: Concurrent workloads (same-repo fails closed on lock; separate repos run in parallel).
      const makePassRepo = (name: string) => {
        const repo = join(dir, name);
        mkdirSync(repo, { recursive: true });
        writeFileSync(join(repo, ".gitignore"), ".ascout/\n");
        writeFileSync(join(repo, "ok.cjs"), 'setTimeout(() => process.exit(0), 600);\n');
        writeFileSync(
          join(repo, "ascout.config.json"),
          JSON.stringify({ version: 1, tasks: { typecheck: { command: ["node", "ok.cjs"] } } }),
        );
        initFixtureRepo(repo);
        writeFileSync(join(repo, "ok.cjs"), 'setTimeout(() => process.exit(0), 600); // dirty\n');
        return repo;
      };
      const sameRepo = makePassRepo("same-lock-repo");
      const parRepo1 = makePassRepo("par-repo-1");
      const parRepo2 = makePassRepo("par-repo-2");
      const runWithSandbox = async (repo: string): Promise<"pass" | "incomplete" | "lock_or_error"> => {
        try {
          const outcome = await runCheck(repo, {
            taskEnvironment: allowlistedTaskEnvironmentV1(process.env, process.platform, []),
            prepareTaskSandbox: async (canonicalRoot) => prepareTaskSandboxV1(canonicalRoot),
          });
          return outcome.receipt.tasks.some((t) => t.task_id === "typecheck" && t.status === "PASS")
            ? "pass"
            : "incomplete";
        } catch (err) {
          if (err instanceof TaskSandboxRefusedError) throw err;
          return "lock_or_error";
        }
      };
      const sameResults = await Promise.all([runWithSandbox(sameRepo), runWithSandbox(sameRepo)]);
      expect(sameResults).toContain("pass");
      expect(sameResults).toContain("lock_or_error");

      const parResults = await Promise.all([runWithSandbox(parRepo1), runWithSandbox(parRepo2)]);
      expect(parResults).toEqual(["pass", "pass"]);
    },
    600_000,
  );

  it("properties 7 & 11 (application layer): rejects planted raw result link/junction and enforces concurrent .ascout/run.lock", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-matrix-app-")));
    scratches.push(dir);

    const mechanism =
      process.platform === "win32"
        ? "windows-appcontainer"
        : process.platform === "darwin"
          ? "macos-sandbox-exec"
          : "linux-bubblewrap";

    // Property 7 (application-layer sandboxResultLink defense across POSIX symlinks and Windows NTFS junctions).
    const linkRepo = join(dir, "link-repo");
    const outsideDir = join(dir, "outside-target");
    const outsideFile = join(outsideDir, "secret.txt");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideFile, "untouched");
    mkdirSync(linkRepo, { recursive: true });
    writeFileSync(join(linkRepo, ".gitignore"), ".ascout/\n");
    writeFileSync(
      join(linkRepo, "plant.cjs"),
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'const destDir = process.argv[2];',
        'if (!destDir) throw new Error("missing destDir");',
        process.platform === "win32"
          ? `fs.symlinkSync(${JSON.stringify(outsideDir)}, path.join(destDir, "planted-junction"), "junction");`
          : `fs.symlinkSync(${JSON.stringify(outsideFile)}, path.join(destDir, "pytest-results.xml"));`,
      ].join("\n"),
    );
    writeFileSync(
      join(linkRepo, "ascout.config.json"),
      JSON.stringify({ version: 1, tasks: { pytestBasic: { command: ["node", "plant.cjs"] } } }),
    );
    initFixtureRepo(linkRepo);

    await expect(
      runCheck(linkRepo, {
        taskEnvironment: allowlistedTaskEnvironmentV1(process.env, process.platform, []),
        prepareTaskSandbox: async () => ({
          sandbox: {
            mechanism,
            wrap: (file, argv, _cwd, writable) => ({ file, argv: [...argv, writable[0]!] }),
            dispose: async () => undefined,
          },
        }),
      }),
    ).rejects.toThrow(/a sandboxed task left a link at .*raw[/\\]pytest/u);
    expect(readFileSync(outsideFile, "utf8")).toBe("untouched");

    // Property 11 (application-layer .ascout/run.lock fail-closed concurrency vs parallel distinct repos).
    const makePassRepo = (name: string) => {
      const repo = join(dir, name);
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(repo, ".gitignore"), ".ascout/\n");
      writeFileSync(join(repo, "ok.cjs"), 'setTimeout(() => process.exit(0), 600);\n');
      writeFileSync(
        join(repo, "ascout.config.json"),
        JSON.stringify({ version: 1, tasks: { typecheck: { command: ["node", "ok.cjs"] } } }),
      );
      initFixtureRepo(repo);
      writeFileSync(join(repo, "ok.cjs"), 'setTimeout(() => process.exit(0), 600); // dirty\n');
      return repo;
    };
    const sameRepo = makePassRepo("same-lock-app");
    const parRepo1 = makePassRepo("par-app-1");
    const parRepo2 = makePassRepo("par-app-2");
    const runPassThrough = async (repo: string): Promise<"pass" | "incomplete" | "lock_or_error"> => {
      try {
        const outcome = await runCheck(repo, {
          taskEnvironment: allowlistedTaskEnvironmentV1(process.env, process.platform, []),
          prepareTaskSandbox: async () => ({
            sandbox: {
              mechanism,
              wrap: (file, argv) => ({ file, argv }),
              dispose: async () => undefined,
            },
          }),
        });
        return outcome.receipt.tasks.some((t) => t.task_id === "typecheck" && t.status === "PASS")
          ? "pass"
          : "incomplete";
      } catch (err) {
        if (err instanceof TaskSandboxRefusedError) throw err;
        return "lock_or_error";
      }
    };
    const sameResults = await Promise.all([runPassThrough(sameRepo), runPassThrough(sameRepo)]);
    expect(sameResults).toContain("pass");
    expect(sameResults).toContain("lock_or_error");

    const parResults = await Promise.all([runPassThrough(parRepo1), runPassThrough(parRepo2)]);
    expect(parResults).toEqual(["pass", "pass"]);
  }, 60_000);

  it("property 12: fails closed on unsupported platforms and unsafe repository/VCS states without running tasks", async () => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-matrix-d-")));
    scratches.push(dir);

    // Unsupported OS platform refusal.
    const freebsd = await prepareTaskSandboxV1(dir, {
      platform: "freebsd",
      prepareLinux: async () => ({ refused: "unexpected" }),
      prepareMacos: async () => ({ refused: "unexpected" }),
      prepareWindows: async () => ({ refused: "unexpected" }),
    });
    expect(freebsd).toEqual({ refused: "no task sandbox is available for platform freebsd" });

    const marker = "should-not-run.txt";
    const baseSetup = (name: string): string => {
      const repo = join(dir, name);
      mkdirSync(repo, { recursive: true });
      writeFileSync(join(repo, ".gitignore"), `.ascout/\n${marker}\n`);
      writeFileSync(join(repo, "touch.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");`);
      writeFileSync(
        join(repo, "ascout.config.json"),
        JSON.stringify({ version: 1, tasks: { typecheck: { command: ["node", "touch.cjs"] } } }),
      );
      initFixtureRepo(repo);
      return repo;
    };

    // 1. Worktree (.git file).
    const wtBase = baseSetup("worktree-base");
    const wtRepo = join(dir, "worktree-repo");
    git(wtBase, ["worktree", "add", wtRepo, "-b", "wt-branch"]);
    const wtRes = await checkCliIn(wtRepo, ["check", "--sandbox"]);
    expect(wtRes.code).toBe(2);
    expect(wtRes.stderr).toContain("--sandbox refused");
    expect(existsSync(join(wtRepo, marker))).toBe(false);

    // 2. .gitmodules present.
    const subRepo = baseSetup("submodule-repo");
    writeFileSync(join(subRepo, ".gitmodules"), '[submodule "x"]\n\tpath = x\n\turl = https://example.invalid/x.git\n');
    const subRes = await checkCliIn(subRepo, ["check", "--sandbox"]);
    expect(subRes.code).toBe(2);
    expect(subRes.stderr).toContain("--sandbox refused");
    expect(existsSync(join(subRepo, marker))).toBe(false);

    // 3. .git/config [include].
    const incRepo = baseSetup("include-repo");
    writeFileSync(join(incRepo, ".git", "config"), '[include]\n\tpath = ../outside.cfg\n');
    const incRes = await checkCliIn(incRepo, ["check", "--sandbox"]);
    expect(incRes.code).toBe(2);
    expect(incRes.stderr).toContain("--sandbox refused");
    expect(existsSync(join(incRepo, marker))).toBe(false);

    // 4. .git/hooks link or junction.
    const hooksRepo = baseSetup("hooks-link-repo");
    const outsideHooks = join(dir, "outside-hooks");
    mkdirSync(outsideHooks, { recursive: true });
    rmSync(join(hooksRepo, ".git", "hooks"), { recursive: true, force: true });
    symlinkSync(outsideHooks, join(hooksRepo, ".git", "hooks"), process.platform === "win32" ? "junction" : "dir");
    const hooksRes = await checkCliIn(hooksRepo, ["check", "--sandbox"]);
    expect(hooksRes.code).toBe(2);
    expect(hooksRes.stderr).toContain("--sandbox refused");
    expect(existsSync(join(hooksRepo, marker))).toBe(false);

    // 5. Hard-linked file inside repo on Windows.
    if (process.platform === "win32") {
      const hardRepo = baseSetup("hardlink-repo");
      const outTarget = join(dir, "hard-target.txt");
      writeFileSync(outTarget, "secret");
      linkSync(outTarget, join(hardRepo, "linked.txt"));
      const hardRes = await checkCliIn(hardRepo, ["check", "--sandbox"]);
      expect(hardRes.code).toBe(2);
      expect(hardRes.stderr).toContain("--sandbox refused");
      expect(existsSync(join(hardRepo, marker))).toBe(false);
    }
  });
});
