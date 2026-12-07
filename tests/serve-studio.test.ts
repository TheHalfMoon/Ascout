import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildPlaywrightLaunchOptionsV1,
  resolveBrowserLaunchTargetV1,
} from "../src/browser/playwright-adapter.js";
import { runCli } from "../src/cli.js";
import { sha256HexV1 } from "../src/evidence/cas-store.js";
import { recordEvidenceV1 } from "../src/evidence/manifest.js";
import { acquireRunLock } from "../src/lock.js";
import { computeEvidenceToolV1, computeReleaseToolV1 } from "../src/mcp/read-tools.js";
import { assuranceForV1, serveMcpV1 } from "../src/mcp/server.js";
import {
  ASCOUT_SESSION_COOKIE_NAME,
  createServeAuthManagerV1,
  extractSessionCookieV1,
  hasForbiddenQueryCredentialV1,
  isForbiddenCrossOriginRequestV1,
  isValidLoopbackHostHeaderV1,
  MAX_SERVE_JSON_BODY_BYTES,
  safeEqualUtf8V1,
} from "../src/serve/auth.js";
import {
  parseServeCliArgsV1,
  runServeCommandV1,
  ServeCliUsageError,
} from "../src/serve/cli-command.js";
import {
  extractStudioFindingsV1,
  startServeHttpServerV1,
  type ServeServerHandleV1,
} from "../src/serve/server.js";
import {
  STUDIO_CSP_HEADER_VALUE,
  STUDIO_CSS,
  STUDIO_INDEX_HTML,
  STUDIO_JS,
} from "../src/serve/studio-ui.js";

const tempDirs: string[] = [];

function makeGitRepo(prefix = "ascout-serve-"): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  const git = (args: readonly string[]) =>
    execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.name", "Ascout Test"]);
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, "README.md"), "# Serve Fixture\n", "utf8");
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial commit"]);
  return dir;
}

function rawHttpExchange(opts: {
  port: number;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ statusCode: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: opts.port,
        method: opts.method ?? "GET",
        path: opts.path ?? "/",
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers as Record<string, string | string[] | undefined>,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe("ascout serve CLI args & auth primitives", () => {
  it("parses valid loopback serve flags and strictly rejects non-127.0.0.1 hosts", () => {
    expect(parseServeCliArgsV1([])).toEqual({
      host: "127.0.0.1",
      port: 4321,
      allowExec: false,
    });
    expect(parseServeCliArgsV1(["--host", "127.0.0.1", "--port", "0", "--allow-exec"])).toEqual({
      host: "127.0.0.1",
      port: 0,
      allowExec: true,
    });

    for (const badArgs of [
      ["--host", "0.0.0.0"],
      ["--host", "localhost"],
      ["--host", "::1"],
      ["--host"],
      ["--host", "127.0.0.1", "--host", "127.0.0.1"],
      ["--port"],
      ["--port", "abc"],
      ["--port", "-1"],
      ["--port", "65536"],
      ["--port", "4000", "--port", "4001"],
      ["--allow-exec", "--allow-exec"],
      ["--unknown-flag"],
    ]) {
      expect(() => parseServeCliArgsV1(badArgs)).toThrow(ServeCliUsageError);
    }
    expect(() => parseServeCliArgsV1(["--host", "bad\x1b[31m"])).not.toThrow(/\x1b/);
    expect(() => parseServeCliArgsV1(["--port", "bad\x1b[31m"])).not.toThrow(/\x1b/);
    expect(() => parseServeCliArgsV1(["--bad\x1b[31m"])).not.toThrow(/\x1b/);
  });

  it("enforces constant-time pairing, loopback Host, CSRF, query-secret bans, and strict cookies", () => {
    expect(safeEqualUtf8V1("abc", "abcd")).toBe(false);
    expect(safeEqualUtf8V1("abc", "abd")).toBe(false);
    expect(safeEqualUtf8V1("abc", "abc")).toBe(true);

    expect(isValidLoopbackHostHeaderV1(undefined)).toBe(false);
    expect(isValidLoopbackHostHeaderV1("localhost:4321")).toBe(false);
    expect(isValidLoopbackHostHeaderV1("127.0.0.1")).toBe(true);
    expect(isValidLoopbackHostHeaderV1("127.0.0.1", 80)).toBe(true);
    expect(isValidLoopbackHostHeaderV1("127.0.0.1", 4321)).toBe(false);
    expect(isValidLoopbackHostHeaderV1("127.0.0.1:4321")).toBe(true);
    expect(isValidLoopbackHostHeaderV1("127.0.0.1:4321", 4321)).toBe(true);
    expect(isValidLoopbackHostHeaderV1("127.0.0.1:9999", 4321)).toBe(false);
    expect(isValidLoopbackHostHeaderV1("127.0.0.1:04321", 4321)).toBe(false);
    expect(isValidLoopbackHostHeaderV1("127.0.0.1:0")).toBe(false);
    expect(isValidLoopbackHostHeaderV1("127.0.0.1:99999")).toBe(false);

    expect(hasForbiddenQueryCredentialV1("/")).toBe(false);
    expect(hasForbiddenQueryCredentialV1("/?ok=1")).toBe(false);
    expect(hasForbiddenQueryCredentialV1("/?token=secret")).toBe(true);
    expect(hasForbiddenQueryCredentialV1("/api/overview?code=1234")).toBe(true);
    expect(hasForbiddenQueryCredentialV1("/?csrf=x")).toBe(true);
    expect(hasForbiddenQueryCredentialV1("/?pairing_code=x")).toBe(true);

    expect(
      isForbiddenCrossOriginRequestV1({ origin: "https://evil.example" }, "http://127.0.0.1:4321"),
    ).toBe(true);
    expect(
      isForbiddenCrossOriginRequestV1({ "sec-fetch-site": "cross-site" }, "http://127.0.0.1:4321"),
    ).toBe(true);
    expect(
      isForbiddenCrossOriginRequestV1({ "sec-fetch-site": "same-site" }, "http://127.0.0.1:4321"),
    ).toBe(true);
    expect(
      isForbiddenCrossOriginRequestV1({ referer: "https://evil.example/page" }, "http://127.0.0.1:4321"),
    ).toBe(true);
    expect(
      isForbiddenCrossOriginRequestV1({ referer: "not-a-valid-url" }, "http://127.0.0.1:4321"),
    ).toBe(true);
    expect(
      isForbiddenCrossOriginRequestV1(
        {
          origin: "http://127.0.0.1:4321",
          "sec-fetch-site": "same-origin",
          referer: "http://127.0.0.1:4321/",
        },
        "http://127.0.0.1:4321",
      ),
    ).toBe(false);

    const validHex = "a".repeat(64);
    expect(extractSessionCookieV1(undefined)).toBeNull();
    expect(extractSessionCookieV1("")).toBeNull();
    expect(extractSessionCookieV1("malformed-segment; other=1")).toBeNull();
    expect(extractSessionCookieV1(`${ASCOUT_SESSION_COOKIE_NAME}=not-hex`)).toBeNull();
    expect(extractSessionCookieV1(`x=1; ${ASCOUT_SESSION_COOKIE_NAME}=${validHex}`)).toBe(validHex);

    const mgr = createServeAuthManagerV1();
    expect(mgr.pairingCode).toMatch(/^[0-9a-f]{64}$/u);
    expect(mgr.authenticateCookie(`${ASCOUT_SESSION_COOKIE_NAME}=${validHex}`)).toBeNull();
    expect(mgr.pair("wrong")).toEqual({ ok: false, code: "INVALID_PAIRING_CODE" });

    const paired = mgr.pair(mgr.pairingCode);
    expect(paired.ok).toBe(true);
    if (paired.ok) {
      expect(paired.setCookieHeader).toContain("HttpOnly; SameSite=Strict; Path=/");
      expect(mgr.authenticateCookie("malformed")).toBeNull();
      expect(mgr.authenticateCookie(`${ASCOUT_SESSION_COOKIE_NAME}=${validHex}`)).toBeNull();
      expect(mgr.authenticateCookie(`${ASCOUT_SESSION_COOKIE_NAME}=${paired.session.sessionId}`)).toEqual(
        paired.session,
      );
      expect(mgr.verifyCsrf(paired.session, undefined)).toBe(false);
      expect(mgr.verifyCsrf(paired.session, ["arr"])).toBe(false);
      expect(mgr.verifyCsrf(paired.session, "")).toBe(false);
      expect(mgr.verifyCsrf(paired.session, "wrong")).toBe(false);
      expect(mgr.verifyCsrf(paired.session, paired.session.csrfToken)).toBe(true);
    }
    expect(mgr.pair(mgr.pairingCode)).toEqual({ ok: false, code: "ALREADY_PAIRED" });
  });

  it("keeps Studio HTML/CSS/JS free of unsafe DOM sinks and third-party CDNs or proprietary fonts", () => {
    expect(STUDIO_CSP_HEADER_VALUE).toContain("default-src 'none'");
    expect(STUDIO_CSP_HEADER_VALUE).toContain("script-src 'self'");
    expect(STUDIO_CSP_HEADER_VALUE).toContain("connect-src 'self'");
    expect(STUDIO_CSP_HEADER_VALUE).toContain("frame-ancestors 'none'");
    expect(STUDIO_INDEX_HTML).toContain("Ascout Studio");
    expect(STUDIO_INDEX_HTML).toContain("Models propose. Evidence decides.");
    expect(STUDIO_CSS).not.toMatch(/fonts\.googleapis|mondwest|cdn\./iu);
    expect(STUDIO_JS).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new\s+Function/u,
    );
  });
});

describe("ascout serve HTTP security & API contract", () => {
  it("binds exclusively to 127.0.0.1, enforces Host/Origin/CSP/CSRF/body limits, and inspects evidence", async () => {
    const repo = makeGitRepo();
    const rec = await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "clean fixture check",
      payload: { ok: true, count: 1 },
    });
    // Record a second manifest and corrupt one extra manifest file on disk for 422 test
    const badManifestId = "ev-corrupt-01";
    writeFileSync(
      join(repo, ".ascout", "evidence", `${badManifestId}.json`),
      "{not-json",
      "utf8",
    );

    const handle = await startServeHttpServerV1({
      root: repo,
      allowExec: false,
      port: 0,
      gitleaksPath: null,
    });
    try {
      const addr = handle.server.address() as AddressInfo;
      expect(addr.address).toBe("127.0.0.1");
      expect(handle.origin).toBe(`http://127.0.0.1:${handle.port}`);

      // Static GET & HEAD routes + security headers
      for (const path of ["/", "/studio.css", "/studio.js"]) {
        const getRes = await fetch(`${handle.origin}${path}`);
        expect(getRes.status).toBe(200);
        expect(getRes.headers.get("content-security-policy")).toBe(STUDIO_CSP_HEADER_VALUE);
        expect(getRes.headers.get("x-content-type-options")).toBe("nosniff");
        expect(getRes.headers.get("x-frame-options")).toBe("DENY");
        expect(getRes.headers.get("referrer-policy")).toBe("no-referrer");
        expect(getRes.headers.get("cache-control")).toBe("no-store");

        const headRes = await fetch(`${handle.origin}${path}`, { method: "HEAD" });
        expect(headRes.status).toBe(200);
        expect(await headRes.text()).toBe("");
      }

      expect((await fetch(`${handle.origin}/favicon.ico`)).status).toBe(204);
      expect((await fetch(`${handle.origin}/missing-asset`)).status).toBe(404);

      // DNS rebinding Host rejection (domain, wrong port, portless, leading zero) & raw request-target validation
      for (const badHostHdr of [
        "evil.example:4321",
        "127.0.0.1:1",
        "127.0.0.1",
        `127.0.0.1:0${handle.port}`,
      ]) {
        const badHost = await rawHttpExchange({
          port: handle.port,
          path: "/api/session",
          headers: { Host: badHostHdr },
        });
        expect(badHost.statusCode, badHostHdr).toBe(403);
        expect(JSON.parse(badHost.body).code).toBe("FORBIDDEN_HOST");
      }

      const doubleSlashTarget = await rawHttpExchange({
        port: handle.port,
        path: "//evil.example/api/session",
      });
      expect(doubleSlashTarget.statusCode).toBe(400);
      expect(JSON.parse(doubleSlashTarget.body).code).toBe("INVALID_REQUEST_TARGET");

      const absTarget = await rawHttpExchange({
        port: handle.port,
        path: `http://127.0.0.1:${handle.port}/api/session`,
      });
      expect(absTarget.statusCode).toBe(400);
      expect(JSON.parse(absTarget.body).code).toBe("INVALID_REQUEST_TARGET");

      // Query credential rejection
      for (const credUrl of ["/?token=secret", "/api/session?code=abc", "/?csrf=1"]) {
        const res = await fetch(`${handle.origin}${credUrl}`);
        expect(res.status).toBe(400);
        expect((await res.json()).code).toBe("QUERY_CREDENTIAL_FORBIDDEN");
      }

      // Cross-origin, Sec-Fetch-Site, and Referer rejection
      for (const badCors of [
        { Origin: "https://evil.example" },
        { "Sec-Fetch-Site": "cross-site" },
        { "Sec-Fetch-Site": "same-site" },
        { Referer: "https://evil.example/x" },
      ] as Record<string, string>[]) {
        const crossOrigin = await rawHttpExchange({
          port: handle.port,
          path: "/api/session",
          headers: badCors,
        });
        expect(crossOrigin.statusCode).toBe(403);
        expect(JSON.parse(crossOrigin.body).code).toBe("CROSS_ORIGIN_FORBIDDEN");
      }

      // Method & auth gates
      expect((await fetch(`${handle.origin}/api/session`, { method: "POST" })).status).toBe(405);
      expect((await fetch(`${handle.origin}/api/overview`)).status).toBe(401);
      expect((await fetch(`${handle.origin}/api/pair`)).status).toBe(405);

      const noCt = await rawHttpExchange({
        port: handle.port,
        method: "POST",
        path: "/api/pair",
        body: JSON.stringify({ code: "x" }),
      });
      expect(noCt.statusCode).toBe(415);

      const wrongCt = await fetch(`${handle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: "code=123",
      });
      expect(wrongCt.status).toBe(415);

      const tooBig = await rawHttpExchange({
        port: handle.port,
        method: "POST",
        path: "/api/pair",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "x".repeat(MAX_SERVE_JSON_BODY_BYTES + 32) }),
      });
      expect(tooBig.statusCode).toBe(413);

      const badJson = await fetch(`${handle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{broken",
      });
      expect(badJson.status).toBe(400);

      const arrayJson = await fetch(`${handle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "[1,2]",
      });
      expect(arrayJson.status).toBe(400);

      const emptyCode = await fetch(`${handle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "" }),
      });
      expect(emptyCode.status).toBe(400);

      const badCode = await fetch(`${handle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: "wrong-code" }),
      });
      expect(badCode.status).toBe(403);
      expect((await badCode.json()).code).toBe("INVALID_PAIRING_CODE");

      // Redeem valid single-use pairing code
      const goodPair = await fetch(`${handle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ code: handle.auth.pairingCode }),
      });
      expect(goodPair.status).toBe(200);
      const setCookie = goodPair.headers.get("set-cookie") ?? "";
      expect(setCookie).toContain(`${ASCOUT_SESSION_COOKIE_NAME}=`);
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("SameSite=Strict");
      const cookiePair = setCookie.split(";")[0]!;
      const pairBody = (await goodPair.json()) as { csrf_token: string; allow_exec: boolean };
      expect(pairBody.allow_exec).toBe(false);

      // Replay attempt fails cleanly
      const replayPair = await fetch(`${handle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: handle.auth.pairingCode }),
      });
      expect(replayPair.status).toBe(403);
      expect((await replayPair.json()).code).toBe("ALREADY_PAIRED");

      const authHeaders = { Cookie: cookiePair };

      const sessAfter = await fetch(`${handle.origin}/api/session`, { headers: authHeaders });
      expect(sessAfter.status).toBe(200);
      expect(await sessAfter.json()).toMatchObject({
        authenticated: true,
        paired: true,
        allow_exec: false,
      });

      const overviewRes = await fetch(`${handle.origin}/api/overview`, { headers: authHeaders });
      expect(overviewRes.status).toBe(200);
      const overview = (await overviewRes.json()) as { evidence_count: number; corrupt_count: number };
      expect(overview.evidence_count).toBe(1);
      expect(overview.corrupt_count).toBe(1);

      const evListRes = await fetch(`${handle.origin}/api/evidence`, { headers: authHeaders });
      expect(evListRes.status).toBe(200);
      expect((await evListRes.json()).manifests.length).toBe(1);

      const relRes = await fetch(`${handle.origin}/api/release`, { headers: authHeaders });
      expect(relRes.status).toBe(200);

      // Empty /api/findings returns 0 counts cleanly
      const emptyFindings = await fetch(`${handle.origin}/api/findings`, { headers: authHeaders });
      expect(emptyFindings.status).toBe(200);
      expect(await emptyFindings.json()).toMatchObject({
        findings: [],
        counts: { total: 0, security: 0, review: 0, critical: 0, high: 0, medium: 0, low: 0 },
        security_evidence_id: null,
        review_evidence_id: null,
        skipped_tampered_ids: [],
      });

      // Artifact route validation & error gates (400/404/422)
      expect(
        (await fetch(`${handle.origin}/api/evidence/%ZZ/artifact/${"a".repeat(64)}`, { headers: authHeaders })).status,
      ).toBe(400);
      expect(
        (await fetch(`${handle.origin}/api/evidence/${rec.evidence_id}/artifact/%ZZ`, { headers: authHeaders })).status,
      ).toBe(400);
      expect(
        (await fetch(`${handle.origin}/api/evidence/${rec.evidence_id}/artifact/not-sha256`, { headers: authHeaders })).status,
      ).toBe(400);
      expect(
        (await fetch(`${handle.origin}/api/evidence/ev-does-not-exist/artifact/${"a".repeat(64)}`, { headers: authHeaders })).status,
      ).toBe(404);
      expect(
        (await fetch(`${handle.origin}/api/evidence/${badManifestId}/artifact/${"a".repeat(64)}`, { headers: authHeaders })).status,
      ).toBe(422);
      expect(
        (await fetch(`${handle.origin}/api/evidence/${rec.evidence_id}/artifact/${"b".repeat(64)}`, { headers: authHeaders })).status,
      ).toBe(404);

      expect(
        (await fetch(`${handle.origin}/api/evidence/%ZZ`, { headers: authHeaders })).status,
      ).toBe(400);
      expect(
        (await fetch(`${handle.origin}/api/evidence/bad%2Fid`, { headers: authHeaders })).status,
      ).toBe(400);
      expect(
        (await fetch(`${handle.origin}/api/evidence/ev..1`, { headers: authHeaders })).status,
      ).toBe(400);
      expect(
        (await fetch(`${handle.origin}/api/evidence/ev-does-not-exist`, { headers: authHeaders })).status,
      ).toBe(404);
      expect(
        (await fetch(`${handle.origin}/api/evidence/${badManifestId}`, { headers: authHeaders })).status,
      ).toBe(422);
      expect(
        (await fetch(`${handle.origin}/api/evidence/latest`, { headers: authHeaders })).status,
      ).toBe(422);

      const detailRes = await fetch(`${handle.origin}/api/evidence/${rec.evidence_id}`, {
        headers: authHeaders,
      });
      expect(detailRes.status).toBe(200);
      expect((await detailRes.json()).payload).toEqual({ ok: true, count: 1 });

      // Missing/non-JSON CAS blob branch coverage
      const casObjPath = join(
        repo,
        ".ascout",
        "objects",
        "sha256",
        rec.payload_sha256.slice(0, 2),
        rec.payload_sha256,
      );
      rmSync(casObjPath, { force: true });
      const missingCas = await fetch(`${handle.origin}/api/evidence/${rec.evidence_id}`, {
        headers: authHeaders,
      });
      expect(missingCas.status).toBe(200);
      expect((await missingCas.json()).payload).toBeNull();

      // Write non-JSON bytes whose sha256 matches the manifest payload_sha256 copy
      const nonJsonBytes = Buffer.from("plain-non-json-payload", "utf8");
      const nonJsonSha = sha256HexV1(nonJsonBytes);
      const manifestPath = join(repo, ".ascout", "evidence", `${rec.evidence_id}.json`);
      const mObj = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      mObj.payload_sha256 = nonJsonSha;
      writeFileSync(manifestPath, `${JSON.stringify(mObj, null, 2)}\n`, "utf8");
      const nonJsonObjDir = join(repo, ".ascout", "objects", "sha256", nonJsonSha.slice(0, 2));
      mkdirSync(nonJsonObjDir, { recursive: true });
      writeFileSync(join(nonJsonObjDir, nonJsonSha), nonJsonBytes);
      const nonJsonDetail = await fetch(`${handle.origin}/api/evidence/${rec.evidence_id}`, {
        headers: authHeaders,
      });
      expect(nonJsonDetail.status).toBe(200);
      expect((await nonJsonDetail.json()).payload).toBeNull();

      // Unknown /api/* route
      expect((await fetch(`${handle.origin}/api/unknown`, { headers: authHeaders })).status).toBe(404);

      // /api/exec gates in read-only mode
      expect((await fetch(`${handle.origin}/api/exec`, { headers: authHeaders })).status).toBe(405);
      const noCsrf = await fetch(`${handle.origin}/api/exec`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ action: "release" }),
      });
      expect(noCsrf.status).toBe(403);
      expect((await noCsrf.json()).code).toBe("INVALID_CSRF_TOKEN");

      const execDisabled = await fetch(`${handle.origin}/api/exec`, {
        method: "POST",
        headers: {
          ...authHeaders,
          "Content-Type": "application/json",
          "X-Ascout-Csrf": pairBody.csrf_token,
        },
        body: JSON.stringify({ action: "release" }),
      });
      expect(execDisabled.status).toBe(403);
      expect((await execDisabled.json()).code).toBe("EXEC_DISABLED");
    } finally {
      await handle.close();
    }
  }, 30_000);

  it("supports --allow-exec actions, honors Principle IV admission on check, handles run.lock conflicts and 500 redaction", async () => {
    const repo = makeGitRepo("ascout-serve-exec-");
    writeFileSync(
      join(repo, "ascout.config.json"),
      JSON.stringify({
        version: 1,
        tasks: { lint: { command: [process.execPath, "-e", "process.exit(0)"] } },
      }),
      "utf8",
    );
    execFileSync("git", ["add", "ascout.config.json"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "add config"], { cwd: repo, stdio: "ignore" });
    // Mutate command surface in working tree; Studio MUST NOT escalate admission.
    writeFileSync(
      join(repo, "ascout.config.json"),
      JSON.stringify({
        version: 1,
        tasks: { lint: { command: [process.execPath, "-e", "console.log('changed')"] } },
      }),
      "utf8",
    );

    const handle = await startServeHttpServerV1({
      root: repo,
      allowExec: true,
      port: 0,
      gitleaksPath: null,
    });
    try {
      const pairRes = await fetch(`${handle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: handle.auth.pairingCode }),
      });
      const cookiePair = (pairRes.headers.get("set-cookie") ?? "").split(";")[0]!;
      const { csrf_token } = (await pairRes.json()) as { csrf_token: string };
      const postHeaders = {
        Cookie: cookiePair,
        "Content-Type": "application/json",
        "X-Ascout-Csrf": csrf_token,
      };

      const badAction = await fetch(`${handle.origin}/api/exec`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({ action: "bogus" }),
      });
      expect(badAction.status).toBe(400);
      expect((await badAction.json()).code).toBe("UNSUPPORTED_EXEC_ACTION");

      const secRes = await fetch(`${handle.origin}/api/exec`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({ action: "security" }),
      });
      expect(secRes.status).toBe(200);
      expect((await secRes.json()).action).toBe("security");

      const revRes = await fetch(`${handle.origin}/api/exec`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({ action: "review" }),
      });
      expect(revRes.status).toBe(200);
      expect((await revRes.json()).action).toBe("review");

      const relRes = await fetch(`${handle.origin}/api/exec`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({ action: "release" }),
      });
      expect(relRes.status).toBe(200);
      expect((await relRes.json()).action).toBe("release");

      // Principle IV check: changed command surface is refused by runCheck
      const chkRes = await fetch(`${handle.origin}/api/exec`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({ action: "check" }),
      });
      expect(chkRes.status).toBe(200);
      const chkBody = (await chkRes.json()) as {
        action: string;
        tasks: readonly { task_type: string; execution_admission?: string; status: string }[];
      };
      expect(chkBody.action).toBe("check");
      expect(
        chkBody.tasks.some(
          (t) => t.execution_admission === "refused_changed_surface" && t.status === "NOT_RUN",
        ),
      ).toBe(true);

      // External run.lock conflict -> 409 RUN_IN_PROGRESS
      const heldLock = await acquireRunLock(repo);
      try {
        const lockRes = await fetch(`${handle.origin}/api/exec`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ action: "security" }),
        });
        expect(lockRes.status).toBe(409);
        expect((await lockRes.json()).code).toBe("RUN_IN_PROGRESS");
      } finally {
        await heldLock.release();
      }

      // Concurrent in-flight request -> 409 RUN_IN_PROGRESS
      const [firstExec, secondExec] = await Promise.all([
        fetch(`${handle.origin}/api/exec`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ action: "check" }),
        }),
        fetch(`${handle.origin}/api/exec`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ action: "security" }),
        }),
      ]);
      expect([firstExec.status, secondExec.status].sort((a, b) => a - b)).toEqual([200, 409]);

      // Replace .ascout/evidence directory with a file -> unexpected FS error -> 500 redacted
      rmSync(join(repo, ".ascout", "evidence"), { recursive: true, force: true });
      writeFileSync(join(repo, ".ascout", "evidence"), "not-a-directory", "utf8");
      const err500 = await fetch(`${handle.origin}/api/exec`, {
        method: "POST",
        headers: postHeaders,
        body: JSON.stringify({ action: "release" }),
      });
      expect(err500.status).toBe(500);
      const errBody = (await err500.json()) as { code: string; message: string };
      expect(errBody.code).toBe("INTERNAL_ERROR");
      expect(errBody.message).not.toContain(repo);
    } finally {
      await handle.close();
    }

    // Response byte cap (413 RESPONSE_TOO_LARGE) & clean /api/evidence/latest lookup
    const cappedRepo = makeGitRepo("ascout-serve-capped-");
    await recordEvidenceV1(cappedRepo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "clean latest",
      payload: { ok: true },
    });
    const fullCleanHandle = await startServeHttpServerV1({
      root: cappedRepo,
      allowExec: false,
      port: 0,
      gitleaksPath: null,
    });
    try {
      const pClean = await fetch(`${fullCleanHandle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: fullCleanHandle.auth.pairingCode }),
      });
      const ckClean = (pClean.headers.get("set-cookie") ?? "").split(";")[0]!;
      const latestRes = await fetch(`${fullCleanHandle.origin}/api/evidence/latest`, {
        headers: { Cookie: ckClean },
      });
      expect(latestRes.status).toBe(200);
    } finally {
      await fullCleanHandle.close();
    }

    const cappedHandle = await startServeHttpServerV1({
      root: cappedRepo,
      allowExec: false,
      port: 0,
      gitleaksPath: null,
      maxResponseBytes: 64,
    });
    try {
      const pCap = await fetch(`${cappedHandle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: cappedHandle.auth.pairingCode }),
      });
      expect(pCap.status).toBe(413);
      expect((await pCap.json()).code).toBe("RESPONSE_TOO_LARGE");
    } finally {
      await cappedHandle.close();
    }

    // Also cover computeSecurityV1 operational error branch, GH_TOKEN redaction, timeouts, and abort cancellation
    const ghSecret = ["ghp_", "serveSecretToken", "_987654321"].join("");
    const prevGhToken = process.env.GH_TOKEN;
    process.env.GH_TOKEN = ghSecret;
    try {
      const secSecretRepo = makeGitRepo("ascout-serve-secret-");
      writeFileSync(
        join(secSecretRepo, "app.ts"),
        `export const tok = "Bearer ${ghSecret}";\n`,
        "utf8",
      );
      execFileSync("git", ["add", "app.ts"], { cwd: secSecretRepo, stdio: "ignore" });
      execFileSync("git", ["commit", "-q", "-m", "add secret fixture"], { cwd: secSecretRepo, stdio: "ignore" });
      const secSecretHandle = await startServeHttpServerV1({
        root: secSecretRepo,
        allowExec: true,
        port: 0,
        gitleaksPath: null,
      });
      try {
        const pSec = await fetch(`${secSecretHandle.origin}/api/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: secSecretHandle.auth.pairingCode }),
        });
        const ckSec = (pSec.headers.get("set-cookie") ?? "").split(";")[0]!;
        const { csrf_token: csrfSec } = (await pSec.json()) as { csrf_token: string };
        const secOut = await fetch(`${secSecretHandle.origin}/api/exec`, {
          method: "POST",
          headers: { Cookie: ckSec, "Content-Type": "application/json", "X-Ascout-Csrf": csrfSec },
          body: JSON.stringify({ action: "security" }),
        });
        expect(secOut.status).toBe(200);
        const secText = await secOut.text();
        expect(secText).not.toContain(ghSecret);
        expect(secText).not.toContain("987654321");
      } finally {
        await secSecretHandle.close();
      }
    } finally {
      if (prevGhToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevGhToken;
    }

    const timeoutRepo = makeGitRepo("ascout-serve-timeout-");
    writeFileSync(
      join(timeoutRepo, "ascout.config.json"),
      JSON.stringify({
        version: 1,
        tasks: { lint: { command: [process.execPath, "-e", "setTimeout(() => {}, 5000)"] } },
      }),
      "utf8",
    );
    execFileSync("git", ["add", "ascout.config.json"], { cwd: timeoutRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-q", "-m", "slow task"], { cwd: timeoutRepo, stdio: "ignore" });

    // 1. Pre-aborted server signal -> 504 EXEC_ABORTED on release
    const preAbortAc = new AbortController();
    preAbortAc.abort();
    const preAbortHandle = await startServeHttpServerV1({
      root: timeoutRepo,
      allowExec: true,
      port: 0,
      gitleaksPath: null,
      signal: preAbortAc.signal,
    });
    try {
      const pPre = await fetch(`${preAbortHandle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: preAbortHandle.auth.pairingCode }),
      });
      const ckPre = (pPre.headers.get("set-cookie") ?? "").split(";")[0]!;
      const { csrf_token: csrfPre } = (await pPre.json()) as { csrf_token: string };
      const abortedRel = await fetch(`${preAbortHandle.origin}/api/exec`, {
        method: "POST",
        headers: { Cookie: ckPre, "Content-Type": "application/json", "X-Ascout-Csrf": csrfPre },
        body: JSON.stringify({ action: "release" }),
      });
      expect(abortedRel.status).toBe(504);
      expect((await abortedRel.json()).code).toBe("EXEC_ABORTED");
    } finally {
      await preAbortHandle.close();
    }

    // 2. Execution timeout + client disconnect cancellation on sleeping check
    const slowHandle = await startServeHttpServerV1({
      root: timeoutRepo,
      allowExec: true,
      port: 0,
      gitleaksPath: null,
      execTimeoutMs: 120,
    });
    try {
      const pSlow = await fetch(`${slowHandle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: slowHandle.auth.pairingCode }),
      });
      const ckSlow = (pSlow.headers.get("set-cookie") ?? "").split(";")[0]!;
      const { csrf_token: csrfSlow } = (await pSlow.json()) as { csrf_token: string };
      const timedOut = await fetch(`${slowHandle.origin}/api/exec`, {
        method: "POST",
        headers: { Cookie: ckSlow, "Content-Type": "application/json", "X-Ascout-Csrf": csrfSlow },
        body: JSON.stringify({ action: "check" }),
      });
      expect(timedOut.status).toBe(504);
      expect((await timedOut.json()).code).toBe("EXEC_ABORTED");

      await new Promise<void>((resolveDrop) => {
        const reqDrop = httpRequest({
          host: "127.0.0.1",
          port: slowHandle.port,
          method: "POST",
          path: "/api/exec",
          headers: { Cookie: ckSlow, "Content-Type": "application/json", "X-Ascout-Csrf": csrfSlow },
        });
        reqDrop.on("error", () => {});
        reqDrop.write(JSON.stringify({ action: "check" }));
        reqDrop.end();
        setTimeout(() => {
          reqDrop.destroy();
          setTimeout(resolveDrop, 350);
        }, 50);
      });
    } finally {
      await slowHandle.close();
    }

    // Also cover computeSecurityV1 operational error branch (partial-clone enabled after server start)
    const secFailRepo = makeGitRepo("ascout-serve-secfail-");
    const secFailHandle = await startServeHttpServerV1({
      root: secFailRepo,
      allowExec: true,
      port: 0,
      gitleaksPath: null,
    });
    try {
      execFileSync("git", ["config", "extensions.partialclone", "true"], {
        cwd: secFailRepo,
        stdio: "ignore",
      });
      const pRes = await fetch(`${secFailHandle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: secFailHandle.auth.pairingCode }),
      });
      const ck = (pRes.headers.get("set-cookie") ?? "").split(";")[0]!;
      const { csrf_token } = (await pRes.json()) as { csrf_token: string };
      const secFail = await fetch(`${secFailHandle.origin}/api/exec`, {
        method: "POST",
        headers: { Cookie: ck, "Content-Type": "application/json", "X-Ascout-Csrf": csrf_token },
        body: JSON.stringify({ action: "security" }),
      });
      expect(secFail.status).toBe(500);
      expect((await secFail.json()).code).toBe("EXEC_FAILED");

      const revFail = await fetch(`${secFailHandle.origin}/api/exec`, {
        method: "POST",
        headers: { Cookie: ck, "Content-Type": "application/json", "X-Ascout-Csrf": csrf_token },
        body: JSON.stringify({ action: "review" }),
      });
      expect(revFail.status).toBe(500);
      expect((await revFail.json()).code).toBe("EXEC_FAILED");
    } finally {
      await secFailHandle.close();
    }
  }, 240_000);

  it("serves sanitized /api/findings across security+review and enforces artifact MIME allowlist and integrity checks", async () => {
    const repo = makeGitRepo("ascout-serve-findings-art-");
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const secRec = await recordEvidenceV1(repo, {
      kind: "security",
      verdict: "FINDINGS",
      exit_code: 1,
      summary: "security findings seeded",
      payload: {
        findings: [
          {
            rule_id: "SEC008",
            severity: "critical",
            path: `${repo}/src/a.ts`,
            start_line: 10,
            message: `Found in ${repo}`,
          },
          {
            rule_id: "SEC001",
            severity: "high",
            path: "src/b.ts",
            start_line: 4,
            message: "Dynamic exec",
          },
          {
            rule_id: "SEC007",
            severity: "medium",
            path: "src/c.ts",
            start_line: 9,
            message: "Weak md5",
          },
        ],
      },
      created_at: "2026-01-01T00:00:01.000Z",
    });
    const revRec = await recordEvidenceV1(repo, {
      kind: "review",
      verdict: "FINDINGS",
      exit_code: 1,
      summary: "review findings seeded",
      payload: {
        findings: [
          "ignored-non-object",
          {
            rule_id: "REV002",
            severity: "error",
            path: "src/r.ts",
            line: 7,
            message: "error bucket maps to high",
          },
          {
            rule_id: "REV008",
            severity: "unknown-sev",
            path: "src/l.ts",
            message: "no line maps to null",
          },
          {},
        ],
      },
      artifacts: [
        { role: "screenshot", media_type: "image/png", content: pngBytes },
        { role: "report", media_type: "application/json", content: '{"ok":true}\n' },
        { role: "unsafe_html", media_type: "text/html", content: "<script>alert(1)</script>" },
        { role: "unsafe_svg", media_type: "image/svg+xml", content: "<svg onload=alert(1)/>" },
      ],
      created_at: "2026-01-01T00:00:02.000Z",
    });

    const handle = await startServeHttpServerV1({ root: repo, allowExec: false, port: 0, gitleaksPath: null });
    try {
      const pRes = await fetch(`${handle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: handle.auth.pairingCode }),
      });
      const ck = (pRes.headers.get("set-cookie") ?? "").split(";")[0]!;
      const h = { Cookie: ck };

      const fRes = await fetch(`${handle.origin}/api/findings`, { headers: h });
      expect(fRes.status).toBe(200);
      const fBody = (await fRes.json()) as {
        findings: Array<{ source_kind: string; rule_id: string; bucket: string; path: string; line: number | null; message: string }>;
        counts: { total: number; security: number; review: number; critical: number; high: number; medium: number; low: number };
        security_evidence_id: string;
        review_evidence_id: string;
        skipped_tampered_ids: string[];
      };
      expect(fBody.security_evidence_id).toBe(secRec.evidence_id);
      expect(fBody.review_evidence_id).toBe(revRec.evidence_id);
      expect(fBody.skipped_tampered_ids).toEqual([]);
      expect(fBody.counts).toEqual({
        total: 6,
        security: 3,
        review: 3,
        critical: 1,
        high: 2,
        medium: 1,
        low: 2,
      });
      expect(fBody.findings[0]!.path).not.toContain(repo);
      expect(fBody.findings[0]!.message).not.toContain(repo);
      expect(fBody.findings.find((f) => f.rule_id === "UNKNOWN")?.line).toBeNull();

      // Safe MIME allowlist serving for PNG, JSON->text/plain, and active HTML/SVG->attachment octet-stream
      const pngArt = revRec.artifacts.find((a) => a.role === "screenshot")!;
      const pngRes = await fetch(`${handle.origin}/api/evidence/${revRec.evidence_id}/artifact/${pngArt.sha256}`, { headers: h });
      expect(pngRes.status).toBe(200);
      expect(pngRes.headers.get("content-type")).toBe("image/png");
      expect(pngRes.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await pngRes.arrayBuffer())).toEqual(pngBytes);

      const jsonArt = revRec.artifacts.find((a) => a.role === "report")!;
      const jsonArtRes = await fetch(`${handle.origin}/api/evidence/${revRec.evidence_id}/artifact/${jsonArt.sha256}`, { headers: h });
      expect(jsonArtRes.status).toBe(200);
      expect(jsonArtRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");

      const htmlArt = revRec.artifacts.find((a) => a.role === "unsafe_html")!;
      const htmlArtRes = await fetch(`${handle.origin}/api/evidence/${revRec.evidence_id}/artifact/${htmlArt.sha256}`, { headers: h });
      expect(htmlArtRes.status).toBe(200);
      expect(htmlArtRes.headers.get("content-type")).toBe("application/octet-stream");
      expect(htmlArtRes.headers.get("content-disposition")).toContain(`attachment; filename="${htmlArt.sha256}.bin"`);

      // Tamper payload CAS -> artifact route fails closed with 422 even when artifact CAS is intact,
      // and /api/findings skips tampered manifest safely
      const secPayPath = join(repo, ".ascout", "objects", "sha256", secRec.payload_sha256.slice(0, 2), secRec.payload_sha256);
      writeFileSync(secPayPath, "not-json-at-all", "utf8");
      const tamperedFindings = await fetch(`${handle.origin}/api/findings`, { headers: h });
      expect(tamperedFindings.status).toBe(200);
      expect((await tamperedFindings.json()).skipped_tampered_ids).toEqual([secRec.evidence_id]);

      const revPayPath = join(repo, ".ascout", "objects", "sha256", revRec.payload_sha256.slice(0, 2), revRec.payload_sha256);
      writeFileSync(revPayPath, Buffer.from("corrupted-payload", "utf8"));
      const revArtAfterPayloadTamper = await fetch(`${handle.origin}/api/evidence/${revRec.evidence_id}/artifact/${pngArt.sha256}`, { headers: h });
      expect(revArtAfterPayloadTamper.status).toBe(422);
      expect((await revArtAfterPayloadTamper.json()).code).toBe("EVIDENCE_TAMPERED");

      // Tamper artifact CAS directly -> hits !casObj.ok 422 branch
      const artPath = join(repo, ".ascout", "objects", "sha256", pngArt.sha256.slice(0, 2), pngArt.sha256);
      writeFileSync(artPath, Buffer.from("bad-art", "utf8"));
      const revArtDirectTamper = await fetch(`${handle.origin}/api/evidence/${revRec.evidence_id}/artifact/${pngArt.sha256}`, { headers: h });
      expect(revArtDirectTamper.status).toBe(422);
      expect((await revArtDirectTamper.json()).code).toBe("EVIDENCE_TAMPERED");
    } finally {
      await handle.close();
    }

    // Artifact byte cap (413 RESPONSE_TOO_LARGE) and malformed/missing-findings extractStudioFindingsV1 guards
    const capArtRepo = makeGitRepo("ascout-serve-art-cap-");
    const recBigArt = await recordEvidenceV1(capArtRepo, {
      kind: "review",
      verdict: "FINDINGS",
      exit_code: 1,
      summary: "missing findings array payload",
      payload: { not_findings: true },
      artifacts: [{ role: "log", media_type: "text/plain", content: "x".repeat(1024) }],
    });
    const capArtHandle = await startServeHttpServerV1({
      root: capArtRepo,
      allowExec: false,
      port: 0,
      gitleaksPath: null,
      maxResponseBytes: 512,
    });
    try {
      const pRes = await fetch(`${capArtHandle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: capArtHandle.auth.pairingCode }),
      });
      const ck = (pRes.headers.get("set-cookie") ?? "").split(";")[0]!;
      const artRes = await fetch(
        `${capArtHandle.origin}/api/evidence/${recBigArt.evidence_id}/artifact/${recBigArt.artifacts[0]!.sha256}`,
        { headers: { Cookie: ck } },
      );
      expect(artRes.status).toBe(413);
      expect((await artRes.json()).code).toBe("RESPONSE_TOO_LARGE");

      const noArrFindings = await fetch(`${capArtHandle.origin}/api/findings`, { headers: { Cookie: ck } });
      expect(noArrFindings.status).toBe(200);
      expect((await noArrFindings.json()).counts.total).toBe(0);
    } finally {
      await capArtHandle.close();
    }

    // Exercise extractStudioFindingsV1 missing CAS & non-JSON CAS guards directly
    const edgeRepo = makeGitRepo("ascout-serve-findings-edge-");
    const validRec = await recordEvidenceV1(edgeRepo, {
      kind: "security",
      verdict: "PASS",
      exit_code: 0,
      summary: "edge findings",
      payload: { findings: [] },
    });
    const outEdge: unknown[] = [];
    extractStudioFindingsV1(
      edgeRepo,
      { ...validRec, kind: "security", payload_sha256: "0".repeat(64) },
      outEdge as never[],
    );
    expect(outEdge).toEqual([]);
    const nonJsonBuf = Buffer.from("{bad-json", "utf8");
    const nonJsonDigest = sha256HexV1(nonJsonBuf);
    const nonJsonShard = join(edgeRepo, ".ascout", "objects", "sha256", nonJsonDigest.slice(0, 2));
    mkdirSync(nonJsonShard, { recursive: true });
    writeFileSync(join(nonJsonShard, nonJsonDigest), nonJsonBuf);
    extractStudioFindingsV1(
      edgeRepo,
      { ...validRec, kind: "security", payload_sha256: nonJsonDigest },
      outEdge as never[],
    );
    expect(outEdge).toEqual([]);
  }, 60_000);
});

describe("ascout serve CLI command, signal handling, and live Chromium Studio E2E", () => {
  it("handles pre-aborted signals, live aborts, EADDRINUSE exit 2, and CLI dispatch", async () => {
    const repo = makeGitRepo("ascout-serve-cli-");
    const preAborted = new AbortController();
    preAborted.abort();
    const stderrPre: string[] = [];
    expect(
      await runServeCommandV1(
        repo,
        { host: "127.0.0.1", port: 0, allowExec: false },
        { writeStderr: (t) => stderrPre.push(t) },
        { signal: preAborted.signal },
      ),
    ).toBe(0);
    expect(stderrPre.join("")).toContain("Single-use pairing code:");

    // Live abort signal & port collision (EADDRINUSE -> exit 2)
    let occupiedHandle: ServeServerHandleV1 | undefined;
    const liveAc = new AbortController();
    const stderrLive: string[] = [];
    const exitPromise = runServeCommandV1(
      repo,
      { host: "127.0.0.1", port: 0, allowExec: true },
      { writeStderr: (t) => stderrLive.push(t) },
      {
        signal: liveAc.signal,
        pairingCode: "f".repeat(64),
      },
    );
    await new Promise((r) => setTimeout(r, 150));
    liveAc.abort();
    expect(await exitPromise).toBe(0);

    occupiedHandle = await startServeHttpServerV1({ root: repo, allowExec: false, port: 0, gitleaksPath: null });
    try {
      const stderrDup: string[] = [];
      const dupCode = await runServeCommandV1(
        repo,
        { host: "127.0.0.1", port: occupiedHandle.port, allowExec: false },
        { writeStderr: (t) => stderrDup.push(t) },
      );
      expect(dupCode).toBe(2);
      expect(stderrDup.join("")).toContain("ascout serve:");
    } finally {
      await occupiedHandle.close();
    }

    // Unborn HEAD & repository subdirectory MUST fail closed with exit 2
    const unbornRepo = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-serve-unborn-")));
    tempDirs.push(unbornRepo);
    execFileSync("git", ["init", "-q"], { cwd: unbornRepo, stdio: "ignore" });
    const stderrUnborn: string[] = [];
    expect(
      await runServeCommandV1(unbornRepo, { host: "127.0.0.1", port: 0, allowExec: false }, { writeStderr: (t) => stderrUnborn.push(t) }),
    ).toBe(2);
    expect(stderrUnborn.join("")).toContain("ascout serve:");

    mkdirSync(join(repo, "sub"), { recursive: true });
    const stderrSub: string[] = [];
    expect(
      await runServeCommandV1(join(repo, "sub"), { host: "127.0.0.1", port: 0, allowExec: false }, { writeStderr: (t) => stderrSub.push(t) }),
    ).toBe(2);
    expect(stderrSub.join("")).not.toContain(repo);

    // CLI usage error -> exit 2, non-git serve -> exit 2, non-git security fallthrough -> exit 4
    const nonGit = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-non-git-")));
    tempDirs.push(nonGit);
    const outChunks: string[] = [];
    const errChunks: string[] = [];
    const outSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      outChunks.push(String(chunk));
      return true;
    });
    const errSpy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      errChunks.push(String(chunk));
      return true;
    });
    const consoleErrSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errChunks.push(`${args.map(String).join(" ")}\n`);
    });
    const prevCwd = process.cwd();
    try {
      process.chdir(repo);
      expect(await runCli(["serve", "--host", "0.0.0.0"])).toBe(2);
      expect(errChunks.join("")).toContain("strictly requires --host 127.0.0.1");

      process.chdir(nonGit);
      errChunks.length = 0;
      expect(await runCli(["serve", "--port", "0"])).toBe(2);
      expect(errChunks.join("")).toContain("ascout serve:");

      outChunks.length = 0;
      expect(await runCli(["security", "--format", "json"])).toBe(4);
    } finally {
      process.chdir(prevCwd);
      consoleErrSpy.mockRestore();
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
  }, 120_000);

  it("pairs in Chromium via HttpOnly cookie, inspects evidence, and triggers controlled execution", async () => {
    const target = resolveBrowserLaunchTargetV1();
    const { chromium } = await import("playwright");
    const repo = makeGitRepo("ascout-serve-pw-");
    const pngArtBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    await recordEvidenceV1(repo, {
      kind: "security",
      verdict: "FINDINGS",
      exit_code: 1,
      summary: "seeded studio security finding",
      payload: {
        findings: [
          { rule_id: "SEC001", severity: "high", path: "src/app.ts", start_line: 1, message: "Dynamic eval" },
        ],
      },
      created_at: "2026-01-01T00:00:01.000Z",
    });
    await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "seeded studio check",
      payload: { seeded: true },
      artifacts: [{ role: "screenshot", media_type: "image/png", content: pngArtBytes }],
      created_at: "2026-01-01T00:00:02.000Z",
    });

    const stderrLines: string[] = [];
    const browser = await chromium.launch({
      ...buildPlaywrightLaunchOptionsV1(target, { headless: true }),
      args: ["--disable-dev-shm-usage", "--disable-gpu"],
    });
    try {
      const code = await runServeCommandV1(
        repo,
        { host: "127.0.0.1", port: 0, allowExec: true },
        { writeStderr: (t) => stderrLines.push(t) },
        {
          onReady: async (handle) => {
            const context = await browser.newContext();
            try {
              const page = await context.newPage();
              const pageErrors: string[] = [];
              page.on("pageerror", (e) => pageErrors.push(e.message));

              await page.goto(handle.origin);
              await page.waitForSelector("#pair-code-input");

              // Wrong pairing code renders UI error without crash
              await page.fill("#pair-code-input", "bad-code");
              await page.click("#pair-submit-btn");
              await page.waitForFunction(
                () => (document.getElementById("pair-error")?.textContent ?? "").length > 0,
              );

              // Valid pairing code swaps to dashboard + sets HttpOnly cookie
              await page.fill("#pair-code-input", handle.auth.pairingCode);
              await page.click("#pair-submit-btn");
              await page.waitForSelector("#evidence-detail-box");

              // HttpOnly cookie MUST NOT be readable by document.cookie
              const docCookie = await page.evaluate(() => document.cookie);
              expect(docCookie).not.toContain(ASCOUT_SESSION_COOKIE_NAME);

              // Verify mandatory local-only integrity disclosure in Chromium UI
              const disc = await page.textContent("#evidence-integrity-disclosure");
              expect(disc).toContain("local_content_hash_only");

              // Inspect seeded evidence manifest + CAS payload + PNG artifact preview
              await page.getByRole("button", { name: "Inspect" }).first().click();
              await page.waitForFunction(() =>
                (document.getElementById("evidence-detail-box")?.textContent ?? "").includes("seeded"),
              );
              await page.waitForSelector("#evidence-artifact-preview img");
              expect(await page.locator("#findings-card").count()).toBe(1);
              await page.selectOption("#findings-severity-filter", "high");
              await page.selectOption("#findings-kind-filter", "security");
              await page.fill("#findings-search-input", "SEC001");

              // Execute release action through CSRF-protected POST /api/exec
              await page.click("#exec-btn-release");
              await page.waitForFunction(() =>
                (document.getElementById("exec-result-box")?.textContent ?? "").includes('"action": "release"'),
              );
              expect(pageErrors).toEqual([]);
            } finally {
              await context.close();
            }
          },
        },
      );
      expect(code).toBe(0);

      // Read-only Studio mode: disabled exec buttons, corrupt manifest banner, mandatory disclosure, and inert XSS payload
      const roRepo = makeGitRepo("ascout-serve-pw-ro-");
      const xssPayload = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>';
      await recordEvidenceV1(roRepo, {
        kind: "check",
        verdict: "PASS",
        exit_code: 0,
        summary: `xss-summary ${xssPayload}`,
        payload: { xss: xssPayload },
      });
      writeFileSync(join(roRepo, ".ascout", "evidence", "corrupt.json"), "{corrupt", "utf8");
      const roCode = await runServeCommandV1(
        roRepo,
        { host: "127.0.0.1", port: 0, allowExec: false },
        { writeStderr: () => {} },
        {
          onReady: async (handle) => {
            const context = await browser.newContext();
            try {
              const page = await context.newPage();
              const pageErrors: string[] = [];
              page.on("pageerror", (e) => pageErrors.push(e.message));
              await page.goto(handle.origin);
              await page.fill("#pair-code-input", handle.auth.pairingCode);
              await page.click("#pair-submit-btn");
              await page.waitForSelector("#evidence-integrity-disclosure");

              expect(await page.textContent("#evidence-integrity-disclosure")).toContain("local_content_hash_only");
              expect(await page.textContent("#evidence-corrupt-warning")).toContain("corrupt.json");
              for (const id of ["#exec-btn-security", "#exec-btn-review", "#exec-btn-release", "#exec-btn-check"]) {
                expect(await page.isDisabled(id)).toBe(true);
              }
              expect(await page.locator("#findings-card").count()).toBe(1);
              await page.getByRole("button", { name: "Inspect" }).first().click();
              await page.waitForFunction(() =>
                (document.getElementById("evidence-detail-box")?.textContent ?? "").includes("xss"),
              );
              const xssTriggered = await page.evaluate(() => (window as unknown as { __xss?: number }).__xss ?? null);
              expect(xssTriggered).toBeNull();
              expect(await page.locator("#app-root img, #app-root script").count()).toBe(0);
              expect(pageErrors).toEqual([]);
            } finally {
              await context.close();
            }
          },
        },
      );
      expect(roCode).toBe(0);
    } finally {
      await browser.close();
    }
  }, 180_000);

  it("exposes read-only MCP ascout_evidence and ascout_release tools with assurance NONE and containment", async () => {
    const repo = makeGitRepo("ascout-serve-mcp-");
    const nonGit = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-mcp-nongit-")));
    tempDirs.push(nonGit);
    const targetOutside = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-mcp-outside-")));
    tempDirs.push(targetOutside);

    expect(assuranceForV1("ascout_evidence", 0)).toBe("NONE");
    expect(assuranceForV1("ascout_release", 0)).toBe("NONE");
    expect(assuranceForV1("ascout_review", 4)).toBe("INCOMPLETE");

    // Empty git repo -> state: "none", computeReleaseToolV1 -> INCOMPLETE (exit 4)
    expect(computeEvidenceToolV1(repo)).toMatchObject({
      kind: "report",
      exit_code: 0,
      report: { state: "none" },
    });
    expect(await computeReleaseToolV1(repo)).toMatchObject({
      kind: "report",
      exit_code: 4,
      report: { verdict: "INCOMPLETE" },
    });

    // Non-git -> error exit 2 with redacted path
    const evNonGit = computeEvidenceToolV1(nonGit);
    expect(evNonGit).toMatchObject({ kind: "error", exit_code: 2 });
    const relNonGit = await computeReleaseToolV1(nonGit);
    expect(relNonGit).toMatchObject({ kind: "error", exit_code: 2 });

    // Recorded evidence -> state: "found", plus serveMcpV1 switch dispatch
    await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "mcp check",
      payload: { ok: true },
    });
    const evFound = computeEvidenceToolV1(repo);
    expect(evFound).toMatchObject({
      kind: "report",
      exit_code: 0,
      report: { state: "found", integrity_status: "CONTENT_INTEGRITY_VERIFIED" },
    });

    const input = new PassThrough();
    const output = new PassThrough();
    let buf = "";
    const parsedMsgs: Array<{ id: number; result: { content: [{ text: string }] } }> = [];
    output.on("data", (c: Buffer) => {
      buf += c.toString("utf8");
      while (buf.includes("\n")) {
        const nl = buf.indexOf("\n");
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line.length > 0) parsedMsgs.push(JSON.parse(line));
      }
    });
    const waitMsgs = async (count: number) => {
      const deadline = Date.now() + 20_000;
      while (parsedMsgs.length < count) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${count} MCP replies`);
        await new Promise((r) => setTimeout(r, 15));
      }
    };
    const serverPromise = serveMcpV1({ root: repo, gitleaksPath: null, input, output });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })}\n`);
    await waitMsgs(1);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ascout_evidence" } })}\n`);
    await waitMsgs(2);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ascout_release" } })}\n`);
    await waitMsgs(3);
    input.end();
    expect(await serverPromise).toBe(0);
    expect(JSON.parse(parsedMsgs.find((m) => m.id === 2)!.result.content[0].text)).toMatchObject({ assurance: "NONE", report: { state: "found" } });
    expect(JSON.parse(parsedMsgs.find((m) => m.id === 3)!.result.content[0].text)).toMatchObject({ assurance: "NONE", exit_code: 4 });

    // Symlinked .ascout/evidence and .ascout/objects/sha256 -> refused / error
    const linkRepo = makeGitRepo("ascout-serve-link-");
    mkdirSync(join(linkRepo, ".ascout"), { recursive: true });
    symlinkSync(targetOutside, join(linkRepo, ".ascout", "evidence"), process.platform === "win32" ? "junction" : "dir");
    expect(computeEvidenceToolV1(linkRepo)).toMatchObject({ kind: "report", report: { state: "refused" } });
    expect(await computeReleaseToolV1(linkRepo)).toMatchObject({ kind: "error", exit_code: 2 });

    const shaLinkRepo = makeGitRepo("ascout-serve-shalink-");
    mkdirSync(join(shaLinkRepo, ".ascout", "objects"), { recursive: true });
    symlinkSync(targetOutside, join(shaLinkRepo, ".ascout", "objects", "sha256"), process.platform === "win32" ? "junction" : "dir");
    expect(computeEvidenceToolV1(shaLinkRepo)).toMatchObject({ kind: "report", report: { state: "refused" } });
    expect(await computeReleaseToolV1(shaLinkRepo)).toMatchObject({ kind: "error", exit_code: 2 });
  }, 120_000);
});
