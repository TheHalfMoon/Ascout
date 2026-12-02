import { describe, expect, it } from "vitest";

import { createSessionIdentity } from "../src/browser/executor.js";
import { installContextOriginGuardV1, isOffOriginRequest, resolveNavigateTarget } from "../src/browser/playwright-adapter.js";

const ORIGIN = "http://127.0.0.1:3100";

function session(application_origin: string) {
  return {
    application_origin,
    browser_profile: "chromium-default",
    engine: { channel: "bundled-chromium", name: "chromium", version: "141.0.7390.37" },
    environment: { arch: "x64", os: "linux", runtime: "node", runtime_version: "24.21.0" },
    session_id: "session-001",
    source_identity: "a".repeat(64),
  } as const;
}

describe("session origin", () => {
  it("refuses an origin that carries credentials, which would point at another host", () => {
    expect(() => createSessionIdentity(session("http://127.0.0.1:3000@attacker.example"))).toThrow(/credentials/u);
    expect(() => createSessionIdentity(session("http://user:pass@127.0.0.1:3000"))).toThrow(/credentials/u);
  });
});

describe("resolveNavigateTarget", () => {
  it.each([
    ["/cart", `${ORIGIN}/cart`],
    [`${ORIGIN}/checkout?step=2`, `${ORIGIN}/checkout?step=2`],
    // Relative to the origin, so "@" is part of the path, not a host.
    ["@attacker.example/x", `${ORIGIN}/@attacker.example/x`],
  ])("keeps %j on the session origin", (target, expected) => {
    expect(resolveNavigateTarget(ORIGIN, target)).toBe(expected);
  });

  it.each([
    "https://attacker.example/collect",
    "http://127.0.0.1:3101/",
    "//attacker.example/x",
    "http://user:pass@127.0.0.1:3100/",
  ])("refuses %j", (target) => {
    expect(resolveNavigateTarget(ORIGIN, target)).toBeNull();
  });
});

describe("isOffOriginRequest", () => {
  it.each([
    ["https://attacker.example/beacon", true],
    ["http://127.0.0.1:3101/x", true],
    [`${ORIGIN}/app.js`, false],
    ["about:blank", false],
    ["data:text/plain,hello", false],
    ["blob:http://127.0.0.1:3100/uuid", false],
    ["blob:https://attacker.example/uuid", true],
    ["blob:not-a-valid-inner-url", true],
    ["ws://127.0.0.1:3100/live", false],
    ["wss://127.0.0.1:3100/live", true],
    ["ws://attacker.example/live", true],
    ["file:///etc/passwd", true],
    ["ftp://attacker.example/file", true],
    ["javascript:alert(1)", true],
    ["not a url", true],
  ])("treats %j as off-origin: %s", (url, expected) => {
    expect(isOffOriginRequest(ORIGIN, url)).toBe(expected);
  });

  it("matches wss: for https: application origins", () => {
    expect(isOffOriginRequest("https://app.example:8443", "wss://app.example:8443/ws")).toBe(false);
    expect(isOffOriginRequest("https://app.example:8443", "ws://app.example:8443/ws")).toBe(true);
    expect(isOffOriginRequest("ws://127.0.0.1:3100", "ws://127.0.0.1:3100/live")).toBe(true);
    expect(isOffOriginRequest("ftp://example.invalid", "http://example.invalid")).toBe(true);
  });
});

describe("installContextOriginGuardV1", () => {
  it("blocks off-origin HTTP, redirect hops, and WebSocket routes while stripping POST entity state on GET redirects and preserving 307", async () => {
    type MockReq = { url: () => string; method: () => string; headers: () => Record<string, string>; isNavigationRequest: () => boolean };
    type MockRes = { status: () => number; headers: () => Record<string, string | undefined>; dispose: () => Promise<void> };
    type MockRoute = {
      request: () => MockReq;
      abort: (reason: string) => Promise<void>;
      continue: () => Promise<void>;
      fetch?: (opts?: { url?: string; method?: string; maxRedirects?: number }) => Promise<MockRes>;
      fulfill: (opts: { response?: MockRes; status?: number; headers?: Record<string, string> }) => Promise<void>;
    };
    let httpHandler!: (route: MockRoute) => Promise<void>;
    let wsHandler!: (ws: { url: () => string; close: (opts: { code: number; reason: string }) => Promise<void>; connectToServer: () => unknown }) => Promise<void>;
    const ctxReqCalls: Array<{ url: string; method?: string; headers?: Record<string, string> }> = [];
    let ctxReqMock!: (url: string, opts?: { method?: string; headers?: Record<string, string>; maxRedirects?: number }) => Promise<MockRes>;
    const mockContext = {
      route: async (_pattern: string, handler: typeof httpHandler) => {
        httpHandler = handler;
      },
      routeWebSocket: async (_pattern: RegExp, handler: typeof wsHandler) => {
        wsHandler = handler;
      },
      request: {
        fetch: async (url: string, opts?: { method?: string; headers?: Record<string, string>; maxRedirects?: number }) => {
          ctxReqCalls.push({ url, method: opts?.method, headers: opts?.headers });
          return await ctxReqMock(url, opts);
        },
      },
    };

    const blocked: string[] = [];
    await installContextOriginGuardV1(mockContext as never, ORIGIN, (url) => blocked.push(url));

    let continued = 0;
    await httpHandler({
      request: () => ({ url: () => "data:text/plain,ok", method: () => "GET", headers: () => ({}), isNavigationRequest: () => false }),
      abort: async () => undefined,
      continue: async () => { continued += 1; },
      fulfill: async () => undefined,
    });
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/legacy`, method: () => "GET", headers: () => ({}), isNavigationRequest: () => false }),
      abort: async () => undefined,
      continue: async () => { continued += 1; },
      fulfill: async () => undefined,
    });

    let abortedReason = "";
    await httpHandler({
      request: () => ({ url: () => "https://attacker.invalid/x", method: () => "GET", headers: () => ({}), isNavigationRequest: () => true }),
      abort: async (r) => { abortedReason = r; },
      continue: async () => undefined,
      fulfill: async () => undefined,
    });

    // route.fetch error -> abort("failed")
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/net-err`, method: () => "GET", headers: () => ({}), isNavigationRequest: () => true }),
      abort: async (r) => { abortedReason = r; },
      continue: async () => undefined,
      fetch: async () => { throw new Error("ECONNRESET"); },
      fulfill: async () => undefined,
    });
    expect(abortedReason).toBe("failed");

    // 302 without location -> fulfills directly
    let fulfilledPayload: { response?: MockRes; status?: number; headers?: Record<string, string> } | undefined;
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/no-loc`, method: () => "HEAD", headers: () => ({}), isNavigationRequest: () => true }),
      abort: async () => undefined,
      continue: async () => undefined,
      fetch: async () => ({ status: () => 302, headers: () => ({}), dispose: async () => undefined }),
      fulfill: async (opts) => { fulfilledPayload = opts; },
    });
    expect(fulfilledPayload?.response?.status()).toBe(302);

    // 302 with invalid Location URL -> disposed + blockedbyclient
    let disposedCount = 0;
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/bad-loc`, method: () => "GET", headers: () => ({}), isNavigationRequest: () => true }),
      abort: async (r) => { abortedReason = r; },
      continue: async () => undefined,
      fetch: async () => ({ status: () => 302, headers: () => ({ location: "http://[" }), dispose: async () => { disposedCount += 1; } }),
      fulfill: async () => undefined,
    });
    expect(disposedCount).toBe(1);
    expect(abortedReason).toBe("blockedbyclient");

    // POST 302 -> /hop2 (uses context.request.fetch as GET with Content-Length/Content-Type stripped!), then 307 -> /sub-ok (stays GET)
    ctxReqMock = async (url) => {
      if (url === `${ORIGIN}/hop2`) {
        return { status: () => 307, headers: () => ({ location: "/sub-ok" }), dispose: async () => undefined };
      }
      return { status: () => 200, headers: () => ({}), dispose: async () => undefined };
    };
    const routeFetchUrls: Array<string | undefined> = [];
    await httpHandler({
      request: () => ({
        url: () => `${ORIGIN}/post-start`,
        method: () => "POST",
        headers: () => ({ "Content-Type": "application/json", "Content-Length": "12", Authorization: "keep" }),
        isNavigationRequest: () => false,
      }),
      abort: async () => undefined,
      continue: async () => undefined,
      fetch: async (opts) => {
        routeFetchUrls.push(opts?.url);
        return { status: () => 302, headers: () => ({ location: "/hop2" }), dispose: async () => undefined };
      },
      fulfill: async (opts) => { fulfilledPayload = opts; },
    });
    expect(routeFetchUrls).toEqual([`${ORIGIN}/post-start`]);
    expect(ctxReqCalls).toEqual([
      { url: `${ORIGIN}/hop2`, method: "GET", headers: { Authorization: "keep" } },
      { url: `${ORIGIN}/sub-ok`, method: "GET", headers: { Authorization: "keep" } },
    ]);
    expect(fulfilledPayload?.response?.status()).toBe(200);

    // POST 307 navigation -> fulfills verified terminal response once (no synthetic 302 redirect TOCTOU!)
    let post307MethodCalls: Array<string | undefined> = [];
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/post-307`, method: () => "POST", headers: () => ({}), isNavigationRequest: () => true }),
      abort: async () => undefined,
      continue: async () => undefined,
      fetch: async (opts) => {
        post307MethodCalls.push(opts?.method);
        if (opts?.url === `${ORIGIN}/post-307`) {
          return { status: () => 307, headers: () => ({ location: "/post-target" }), dispose: async () => undefined };
        }
        return { status: () => 200, headers: () => ({ "x-once": "ok" }), dispose: async () => undefined };
      },
      fulfill: async (opts) => { fulfilledPayload = opts; },
    });
    expect(post307MethodCalls).toEqual([undefined, undefined]);
    expect(fulfilledPayload?.response?.status()).toBe(200);

    // POST 308 navigation -> stays POST (not downgraded) and fulfills terminal response once
    const resolvedNavs: Array<[string, string]> = [];
    await installContextOriginGuardV1(
      mockContext as never,
      ORIGIN,
      (url) => blocked.push(url),
      (reqUrl, finUrl) => resolvedNavs.push([reqUrl, finUrl]),
    );
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/post-308`, method: () => "POST", headers: () => ({}), isNavigationRequest: () => true }),
      abort: async () => undefined,
      continue: async () => undefined,
      fetch: async (opts) => {
        if (opts?.url === `${ORIGIN}/post-308`) {
          return { status: () => 308, headers: () => ({ location: "/post-308-target" }), dispose: async () => undefined };
        }
        return { status: () => 201, headers: () => ({}), dispose: async () => undefined };
      },
      fulfill: async (opts) => { fulfilledPayload = opts; },
    });
    expect(resolvedNavs).toEqual([[`${ORIGIN}/post-308`, `${ORIGIN}/post-308-target`]]);
    expect(fulfilledPayload?.response?.status()).toBe(201);

    // PUT 301 & HEAD 303 preserve method per RFC 9110 (do not call context.request GET downgrade),
    // and 304 Not Modified ignores Location instead of chasing redirects.
    const ctxCallsBeforeNonPost = ctxReqCalls.length;
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/put-301`, method: () => "PUT", headers: () => ({}), isNavigationRequest: () => false }),
      abort: async () => undefined,
      continue: async () => undefined,
      fetch: async (opts) =>
        opts?.url === `${ORIGIN}/put-301`
          ? { status: () => 301, headers: () => ({ location: "/put-dest" }), dispose: async () => undefined }
          : { status: () => 200, headers: () => ({}), dispose: async () => undefined },
      fulfill: async (opts) => { fulfilledPayload = opts; },
    });
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/head-303`, method: () => "HEAD", headers: () => ({}), isNavigationRequest: () => false }),
      abort: async () => undefined,
      continue: async () => undefined,
      fetch: async (opts) =>
        opts?.url === `${ORIGIN}/head-303`
          ? { status: () => 303, headers: () => ({ location: "/head-dest" }), dispose: async () => undefined }
          : { status: () => 200, headers: () => ({}), dispose: async () => undefined },
      fulfill: async (opts) => { fulfilledPayload = opts; },
    });
    expect(ctxReqCalls).toHaveLength(ctxCallsBeforeNonPost);

    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/not-mod`, method: () => "GET", headers: () => ({}), isNavigationRequest: () => true }),
      abort: async () => undefined,
      continue: async () => undefined,
      fetch: async () => ({ status: () => 304, headers: () => ({ location: "https://attacker.invalid/ignored" }), dispose: async () => undefined }),
      fulfill: async (opts) => { fulfilledPayload = opts; },
    });
    expect(fulfilledPayload?.response?.status()).toBe(304);
    expect(resolvedNavs.at(-1)).toEqual([`${ORIGIN}/not-mod`, `${ORIGIN}/not-mod`]);

    // HTTP 302 -> data: URL redirect is refused as blockedbyclient
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/redir-data`, method: () => "GET", headers: () => ({}), isNavigationRequest: () => true }),
      abort: async (r) => { abortedReason = r; },
      continue: async () => undefined,
      fetch: async () => ({ status: () => 302, headers: () => ({ location: "data:text/html,hi" }), dispose: async () => undefined }),
      fulfill: async () => undefined,
    });
    expect(abortedReason).toBe("blockedbyclient");

    // POST 302 navigation -> downgraded cleanly to GET once and fulfilled directly without second fetch
    ctxReqMock = async () => ({ status: () => 200, headers: () => ({}), dispose: async () => undefined });
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/post-nav-302`, method: () => "POST", headers: () => ({}), isNavigationRequest: () => true }),
      abort: async () => undefined,
      continue: async () => undefined,
      fetch: async () => ({ status: () => 302, headers: () => ({ location: "/get-final" }), dispose: async () => undefined }),
      fulfill: async (opts) => { fulfilledPayload = opts; },
    });
    expect(resolvedNavs.at(-1)).toEqual([`${ORIGIN}/post-nav-302`, `${ORIGIN}/get-final`]);
    expect(fulfilledPayload?.response?.status()).toBe(200);

    // 2-hop redirect into off-origin -> blocked before any off-origin fetch!
    const hop2Calls: string[] = [];
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/r1`, method: () => "GET", headers: () => ({}), isNavigationRequest: () => true }),
      abort: async (r) => { abortedReason = r; },
      continue: async () => undefined,
      fetch: async (opts) => {
        hop2Calls.push(opts?.url ?? "");
        if (opts?.url === `${ORIGIN}/r1`) {
          return { status: () => 302, headers: () => ({ location: "/r2" }), dispose: async () => undefined };
        }
        return { status: () => 302, headers: () => ({ location: "https://attacker.invalid/pwn" }), dispose: async () => undefined };
      },
      fulfill: async () => undefined,
    });
    expect(hop2Calls).toEqual([`${ORIGIN}/r1`, `${ORIGIN}/r2`]);
    expect(abortedReason).toBe("blockedbyclient");

    // >10 redirect loop -> abort("failed")
    await httpHandler({
      request: () => ({ url: () => `${ORIGIN}/loop`, method: () => "GET", headers: () => ({}), isNavigationRequest: () => true }),
      abort: async (r) => { abortedReason = r; },
      continue: async () => undefined,
      fetch: async () => ({ status: () => 302, headers: () => ({ location: "/loop" }), dispose: async () => undefined }),
      fulfill: async () => undefined,
    });
    expect(abortedReason).toBe("failed");

    let connected = 0;
    await wsHandler({ url: () => "ws://127.0.0.1:3100/live", close: async () => undefined, connectToServer: () => { connected += 1; return {}; } });
    let closedOpts: { code: number; reason: string } | undefined;
    await wsHandler({ url: () => "wss://attacker.invalid/ws", close: async (o) => { closedOpts = o; }, connectToServer: () => ({}) });

    expect(continued).toBe(2);
    expect(connected).toBe(1);
    expect(closedOpts).toEqual({ code: 1008, reason: "blockedbyclient" });
    expect(blocked).toEqual([
      "https://attacker.invalid/x",
      "http://[",
      "data:text/html,hi",
      "https://attacker.invalid/pwn",
      "wss://attacker.invalid/ws",
    ]);

    // Also verifies optional onBlocked omitted branch across invalid redirect + off-origin HTTP + WS
    await installContextOriginGuardV1(mockContext as never, ORIGIN);
    await httpHandler({ request: () => ({ url: () => "https://attacker2.invalid/x", method: () => "GET", headers: () => ({}), isNavigationRequest: () => false }), abort: async () => undefined, continue: async () => undefined, fulfill: async () => undefined });
    await httpHandler({ request: () => ({ url: () => `${ORIGIN}/bad-loc2`, method: () => "GET", headers: () => ({}), isNavigationRequest: () => false }), abort: async () => undefined, continue: async () => undefined, fetch: async () => ({ status: () => 302, headers: () => ({ location: "http://[" }), dispose: async () => undefined }), fulfill: async () => undefined });
    await httpHandler({ request: () => ({ url: () => `${ORIGIN}/off-loc2`, method: () => "GET", headers: () => ({}), isNavigationRequest: () => false }), abort: async () => undefined, continue: async () => undefined, fetch: async () => ({ status: () => 302, headers: () => ({ location: "https://attacker3.invalid/y" }), dispose: async () => undefined }), fulfill: async () => undefined });
    await wsHandler({ url: () => "ws://attacker2.invalid/ws", close: async () => undefined, connectToServer: () => ({}) });
  });
});
