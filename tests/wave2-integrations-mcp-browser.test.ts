import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it, vi } from "vitest";

import { buildPlaywrightLaunchOptionsV1, launchPlaywrightSession, resolveBrowserLaunchTargetV1 } from "../src/browser/playwright-adapter.js";
import { CliUsageError, parseCliArgs, runCli } from "../src/cli.js";
import {
  AGENT_INTEGRATION_TARGETS,
  isAgentIntegrationTargetV1,
  scaffoldAgentConfigsV1,
  scaffoldCiWorkflowV1,
  scaffoldGitHooksV1,
} from "../src/integrations/scaffold.js";
import { computeCapabilitiesToolV1, computeSbomToolV1 } from "../src/mcp/read-tools.js";
import { MCP_SUPPORTED_PROTOCOL_VERSIONS, serveMcpV1 } from "../src/mcp/server.js";

const tempDirs: string[] = [];
const originalCwd = process.cwd();

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeGitRepo(prefix = "ascout-w2-"): string {
  const repo = makeTempDir(prefix);
  execFileSync("git", ["init", "-q"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "user.name", "Ascout Test"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo, windowsHide: true });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo, windowsHide: true });
  writeFileSync(join(repo, "README.md"), "# w2\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repo, windowsHide: true });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, windowsHide: true });
  return repo;
}

afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe("Wave 2: universal integrations, MCP read tools, and sandboxed browser resolution", () => {
  it("scaffolds all 6 agent MCP configs, git hooks, CI workflow, and CLI flags non-destructively", async () => {
    expect(isAgentIntegrationTargetV1("claude")).toBe(true);
    expect(isAgentIntegrationTargetV1("unknown-agent")).toBe(false);

    const repo = makeGitRepo();
    const first = scaffoldAgentConfigsV1(repo, AGENT_INTEGRATION_TARGETS);
    expect(first.every((r) => r.status === "created")).toBe(true);

    const claudeCfg = JSON.parse(readFileSync(join(repo, ".mcp.json"), "utf8")) as { mcpServers: Record<string, { command: string; args: string[] }> };
    expect(claudeCfg.mcpServers.ascout).toEqual({ command: "npx", args: ["--no-install", "ascout", "mcp"] });
    const geminiCfg = JSON.parse(readFileSync(join(repo, ".gemini", "settings.json"), "utf8")) as { mcpServers: Record<string, { trust: boolean }> };
    expect(geminiCfg.mcpServers.ascout?.trust).toBe(false);
    const opencodeCfg = JSON.parse(readFileSync(join(repo, "opencode.json"), "utf8")) as { mcp: Record<string, { enabled: boolean }> };
    expect(opencodeCfg.mcp.ascout?.enabled).toBe(true);
    expect(readFileSync(join(repo, ".codex", "config.toml"), "utf8")).toContain("[mcp_servers.ascout]");

    // Second pass preserves existing entries
    const kept = scaffoldAgentConfigsV1(repo, AGENT_INTEGRATION_TARGETS);
    expect(kept.every((r) => r.status === "kept")).toBe(true);

    // Non-destructive JSON merge preserves unrelated keys
    const repoMerge = makeGitRepo("ascout-w2-merge-");
    writeFileSync(join(repoMerge, ".mcp.json"), JSON.stringify({ theme: "dark", mcpServers: { other: { command: "other" } } }), "utf8");
    writeFileSync(join(repoMerge, "opencode.json"), JSON.stringify({ model: "local" }), "utf8");
    const mergeRes = scaffoldAgentConfigsV1(repoMerge, ["claude", "opencode"]);
    expect(mergeRes.map((r) => r.status)).toEqual(["updated", "updated"]);
    const mergedClaude = JSON.parse(readFileSync(join(repoMerge, ".mcp.json"), "utf8")) as { theme: string; mcpServers: Record<string, unknown> };
    expect(mergedClaude.theme).toBe("dark");
    expect(Object.keys(mergedClaude.mcpServers)).toEqual(["other", "ascout"]);

    // Codex TOML append modes (empty, trailing newline, no trailing newline)
    const repoToml = makeGitRepo("ascout-w2-toml-");
    mkdirSync(join(repoToml, ".codex"), { recursive: true });
    writeFileSync(join(repoToml, ".codex", "config.toml"), "", "utf8");
    expect(scaffoldAgentConfigsV1(repoToml, ["codex"])[0]?.status).toBe("updated");
    writeFileSync(join(repoToml, ".codex", "config.toml"), 'model = "gpt"\n', "utf8");
    expect(scaffoldAgentConfigsV1(repoToml, ["codex"])[0]?.status).toBe("updated");
    expect(readFileSync(join(repoToml, ".codex", "config.toml"), "utf8")).toContain('model = "gpt"\n\n[mcp_servers.ascout]');
    writeFileSync(join(repoToml, ".codex", "config.toml"), 'model = "gpt"', "utf8");
    expect(scaffoldAgentConfigsV1(repoToml, ["codex"])[0]?.status).toBe("updated");
    expect(readFileSync(join(repoToml, ".codex", "config.toml"), "utf8")).toContain('model = "gpt"\n\n[mcp_servers.ascout]');

    // Refuse malformed JSON / wrong types / non-dir paths / dir blocking file
    const repoBad = makeGitRepo("ascout-w2-bad-");
    writeFileSync(join(repoBad, ".mcp.json"), "{broken", "utf8");
    expect(() => scaffoldAgentConfigsV1(repoBad, ["claude"])).toThrow("not valid JSON");
    writeFileSync(join(repoBad, ".mcp.json"), "[]", "utf8");
    expect(() => scaffoldAgentConfigsV1(repoBad, ["claude"])).toThrow("top-level JSON object");
    writeFileSync(join(repoBad, ".mcp.json"), JSON.stringify({ mcpServers: "bad" }), "utf8");
    expect(() => scaffoldAgentConfigsV1(repoBad, ["claude"])).toThrow('field "mcpServers"');
    writeFileSync(join(repoBad, ".codex"), "blocking-file", "utf8");
    expect(() => scaffoldAgentConfigsV1(repoBad, ["codex"])).toThrow("Unsafe non-directory");
    mkdirSync(join(repoBad, "opencode.json"), { recursive: true });
    expect(() => scaffoldAgentConfigsV1(repoBad, ["opencode"])).toThrow("symlink/non-regular/oversized file");

    // Git hooks & CI workflow scaffolding
    const hooksFirst = scaffoldGitHooksV1(repo);
    expect(hooksFirst.activation_command).toBe("git config core.hooksPath .githooks");
    expect(hooksFirst.files.map((f) => f.status)).toEqual(["created", "created"]);
    expect(readFileSync(join(repo, ".githooks", "pre-commit"), "utf8")).toContain("ascout review --staged");
    expect(readFileSync(join(repo, ".githooks", "pre-push"), "utf8")).toContain("ascout check --sandbox");
    expect(scaffoldGitHooksV1(repo).files.map((f) => f.status)).toEqual(["kept", "kept"]);

    const ciFirst = scaffoldCiWorkflowV1(repo);
    expect(ciFirst.status).toBe("created");
    const ciYml = readFileSync(join(repo, ".github", "workflows", "ascout-verify.yml"), "utf8");
    expect(ciYml).toContain("contents: read");
    expect(ciYml).not.toContain("REPLACE_WITH_");
    expect(scaffoldCiWorkflowV1(repo).status).toBe("kept");

    // CLI parsing & execution for init --agent / --hooks / --ci
    expect(parseCliArgs(["init", "--agent", "claude", "--agent", "cursor", "--hooks", "--ci"])).toMatchObject({
      command: "init",
      initAgents: ["claude", "cursor"],
      initHooks: true,
      initCi: true,
    });
    expect(parseCliArgs(["init", "--agent", "all"]).initAgents).toEqual([...AGENT_INTEGRATION_TARGETS]);
    expect(() => parseCliArgs(["check", "--agent", "claude"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["init", "--agent", "bogus"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["init", "--agent"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["check", "--hooks"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["init", "--hooks", "--hooks"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["check", "--ci"])).toThrow(CliUsageError);
    expect(() => parseCliArgs(["init", "--ci", "--ci"])).toThrow(CliUsageError);

    const repoCli = makeGitRepo("ascout-w2-cli-");
    process.chdir(repoCli);
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await runCli(["init", "--agent", "all", "--hooks", "--ci"])).toBe(0);
    const stderrText = errSpy.mock.calls.flat().join("\n");
    expect(stderrText).toContain("ascout init: agents");
    expect(stderrText).toContain("ascout init: hooks");
    expect(stderrText).toContain("ascout init: ci");
    expect(existsSync(join(repoCli, ".github", "workflows", "ascout-verify.yml"))).toBe(true);
  }, 60_000);

  it("exposes ascout_sbom and ascout_capabilities over direct read-tools and stdio MCP server", async () => {
    const repo = makeGitRepo("ascout-w2-mcp-");
    writeFileSync(
      join(repo, "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: { "node_modules/lodash": { version: "4.17.18", integrity: "sha512-TEST" } },
      }),
      "utf8",
    );
    mkdirSync(join(repo, "node_modules", "dep-mit"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "dep-mit", "package.json"), JSON.stringify({ name: "dep-mit", version: "1.0.0", license: "MIT" }), "utf8");

    const sbomRes = computeSbomToolV1(repo);
    expect(sbomRes.kind).toBe("report");
    if (sbomRes.kind === "report") {
      expect(sbomRes.report.kind).toBe("sbom");
      expect(sbomRes.report.sbom.specVersion).toBe("1.5");
      expect(sbomRes.report.licenses.permissive.length).toBe(1);
      expect(sbomRes.report.offline_advisories.length).toBeGreaterThanOrEqual(1);
    }
    expect(computeSbomToolV1(join(repo, "missing-dir")).kind).toBe("error");

    const capRes = computeCapabilitiesToolV1(MCP_SUPPORTED_PROTOCOL_VERSIONS);
    expect(capRes.kind).toBe("report");
    if (capRes.kind === "report") {
      expect(capRes.report.claim_predicate_kinds.length).toBe(24);
      expect(capRes.report.review_rules).toBe("REV001-REV018");
      expect(capRes.report.security_rules).toBe("SEC001-SEC023");
    }

    // Live JSON-RPC session calling ascout_sbom and ascout_capabilities
    const input = new PassThrough();
    const output = new PassThrough();
    let raw = "";
    output.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    const done = serveMcpV1({ root: repo, gitleaksPath: null, input, output });
    const send = (obj: unknown) => input.write(`${JSON.stringify(obj)}\n`);
    const waitCount = async (n: number) => {
      const deadline = Date.now() + 30_000;
      while (raw.split("\n").filter(Boolean).length < n) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${n} MCP responses`);
        await new Promise((r) => setTimeout(r, 20));
      }
      return raw.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { id: number; result: { isError: boolean; content: [{ text: string }] } });
    };
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "w2", version: "1" } } });
    await waitCount(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ascout_capabilities" } });
    await waitCount(2);
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ascout_sbom" } });
    const replies = await waitCount(3);
    input.end();
    expect(await done).toBe(0);

    const capPayload = JSON.parse(replies[1]!.result.content[0].text) as { assurance: string; report: { kind: string } };
    expect(capPayload.assurance).toBe("NONE");
    expect(capPayload.report.kind).toBe("capabilities");

    const sbomPayload = JSON.parse(replies[2]!.result.content[0].text) as { assurance: string; report: { kind: string } };
    expect(sbomPayload.assurance).toBe("NONE");
    expect(sbomPayload.report.kind).toBe("sbom");
  }, 60_000);

  it("resolves sandboxed browser targets cleanly and verifies real local browser session E2E", async () => {
    const fakePw = {
      chromium: { executablePath: () => "/pw/chromium" },
    } as unknown as typeof import("playwright");

    // 1. Bundled Chromium wins by default when present
    expect(
      resolveBrowserLaunchTargetV1(fakePw, {
        platform: "linux",
        env: {},
        isRegularFileFn: (p) => p === "/pw/chromium",
      }),
    ).toEqual({ executablePath: "/pw/chromium", source: "playwright_bundled" });

    // 2. Rejects unsupported ASCOUT_BROWSER_CHANNEL
    expect(() =>
      resolveBrowserLaunchTargetV1(fakePw, {
        platform: "win32",
        env: { ASCOUT_BROWSER_CHANNEL: "firefox" },
        isRegularFileFn: () => true,
      }),
    ).toThrow("Unsupported ASCOUT_BROWSER_CHANNEL");

    // 3. Explicit chromium refuses when bundled binary missing even on Windows
    expect(() =>
      resolveBrowserLaunchTargetV1(fakePw, {
        platform: "win32",
        env: { ASCOUT_BROWSER_CHANNEL: "chromium" },
        isRegularFileFn: () => false,
      }),
    ).toThrow("npx playwright install chromium");

    // 4. Windows fallback & explicit msedge resolve signed Edge executable
    const winEdge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    expect(
      resolveBrowserLaunchTargetV1(fakePw, {
        platform: "win32",
        env: { "PROGRAMFILES(X86)": "C:\\Program Files (x86)", PROGRAMFILES: "C:\\Program Files (x86)" },
        isRegularFileFn: (p) => p === winEdge,
      }),
    ).toEqual({ executablePath: winEdge, launchChannel: "msedge", source: "system_msedge" });

    // 5. Missing both bundled Chromium and Edge fails closed (including duplicate ProgramFiles prefix dedup)
    expect(() =>
      resolveBrowserLaunchTargetV1(fakePw, {
        platform: "linux",
        env: {},
        isRegularFileFn: () => false,
      }),
    ).toThrow("npx playwright install chromium");
    expect(() =>
      resolveBrowserLaunchTargetV1(fakePw, {
        platform: "win32",
        env: { "PROGRAMFILES(X86)": "C:\\Program Files (x86)", PROGRAMFILES: "C:\\Program Files (x86)" },
        isRegularFileFn: () => false,
      }),
    ).toThrow("npx playwright install chromium");
    expect(buildPlaywrightLaunchOptionsV1({ executablePath: "/pw/chromium", source: "playwright_bundled" }, { headless: true })).toEqual({
      headless: true,
      chromiumSandbox: true,
    });
    expect(buildPlaywrightLaunchOptionsV1({ executablePath: winEdge, launchChannel: "msedge", source: "system_msedge" }, null)).toEqual({
      headless: true,
      chromiumSandbox: true,
      channel: "msedge",
    });

    // 6. Real sandboxed local browser E2E against ephemeral 127.0.0.1 server
    const server = createServer((req, res) => {
      if (req.url === "/favicon.ico") {
        res.writeHead(204, { connection: "close" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", connection: "close" });
      res.end(
        '<!doctype html><html><head><title>Ascout W2</title></head><body><h1>Ascout Verified</h1><input aria-label="note" value="ready"/></body></html>',
      );
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      server.close();
      throw new Error("Expected TCP address");
    }
    const origin = `http://127.0.0.1:${addr.port}`;
    const runtime = await launchPlaywrightSession(
      {
        session_id: "w2-e2e-session",
        application_origin: origin,
        source_identity: "rev:w2-e2e",
      } as unknown as Parameters<typeof launchPlaywrightSession>[0],
      { headless: true },
    );
    try {
      const nav = await runtime.executeAction(
        { request_id: "r1", session_id: "w2-e2e-session", kind: "navigate", target: "/", value: null, timeout_ms: 15_000 },
        (t) => t,
      );
      expect(nav.status).toBe("ok");

      const offOrigin = await runtime.executeAction(
        { request_id: "r2", session_id: "w2-e2e-session", kind: "navigate", target: "https://example.invalid/", value: null, timeout_ms: 5_000 },
        (t) => t,
      );
      expect(offOrigin.status).toBe("refused");

      expect(
        await runtime.readTargetText({ request_id: "r3", session_id: "w2-e2e-session", target: "h1", timeout_ms: 5_000 }, (t) => t),
      ).toContain("Ascout Verified");

      const consoleRes = await runtime.executeAssertion({
        request_id: "r4",
        session_id: "w2-e2e-session",
        kind: "console",
        statement: "no console errors observed",
        timeout_ms: 5_000,
      });
      expect(consoleRes.status).toBe("passed");
    } finally {
      await runtime.dispose();
      server.closeAllConnections();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 120_000);
});
