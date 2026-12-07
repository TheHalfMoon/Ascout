/**
 * Spec 016 P016-04: qualified Playwright-backed browser executor.
 *
 * This module adapts the internal BrowserExecutor contract to the pinned
 * `playwright@1.63.0` dependency. It launches Chromium (Playwright's
 * default headless build), opens a fresh BrowserContext per session,
 * executes navigation/action primitives with bounded timeouts, evaluates a
 * constrained console/page-error assertion subset, and disposes every
 * context and browser it creates.
 *
 * Boundaries enforced here:
 *
 * - exact-pin self-enforcement: launch refuses unless the loaded Playwright
 *   package reports exactly `1.63.0`;
 * - no shell: browser provisioning invokes the Playwright CLI through
 *   `node <absolute cli.js> install ...` with fixed argv (never a shell,
 *   never test text);
 * - element targeting flows only through an injected resolver callback;
 *   the P016-06 locator policy provides the real one, tests inject fixture
 *   resolvers, and the adapter never invents selectors;
 * - free-text assertions beyond the console/page-error subset return
 *   `unavailable`; the additive typed path compares literal target text;
 * - versions (Playwright package, browser build, executable path) are
 *   captured on every session for evidence binding.
 */

import { existsSync, lstatSync } from "node:fs";
import { createRequire } from "node:module";
import { win32 as win32Path } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright";
import {
  createActionResponse,
  createAssertionResponse,
  createTextAssertionRequest,
} from "./executor.js";
import type {
  BrowserActionRequest,
  BrowserActionResponse,
  BrowserAssertionRequest,
  BrowserAssertionResponse,
  BrowserSessionIdentity,
  BrowserTextAssertionRequest,
} from "./executor.js";

export const PINNED_PLAYWRIGHT_VERSION = "1.63.0";

const require = createRequire(import.meta.url);

/**
 * Playwright is a development dependency: an installed Ascout package doesn't carry it, and no shipped
 * entry point loads this module. Loading it here, and tolerating its absence, keeps this file importable
 * from an installed package; only code that actually drives a browser needs it, and that code says so.
 */
/**
 * Loads Playwright, or null when the package itself is absent. A broken installation is not a missing
 * one: anything else (a failing dependency inside it, a syntax error) is rethrown with its real cause.
 */
export async function loadPlaywrightV1(load: () => Promise<typeof import("playwright")> = () => import("playwright")): Promise<typeof import("playwright") | null> {
  try {
    return await load();
  } catch (error) {
    if (isMissingPlaywright(error)) return null;
    throw error;
  }
}

const playwright = await loadPlaywrightV1();

/** True only when the playwright package itself can't be found, not when something inside it fails. */
export function isMissingPlaywright(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return (code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND") && /['"]playwright['"]/u.test(String(message));
}

/** Thrown when browser automation is used without Playwright installed. */
export const PLAYWRIGHT_MISSING_TEXT = "the browser engine needs playwright@1.63.0, a development dependency that an installed Ascout package does not include";

/** The Chromium launcher from a loaded Playwright, or the missing-engine error. */
export function chromiumOrThrowV1(loaded: typeof import("playwright") | null): typeof import("playwright").chromium {
  if (loaded === null) throw new Error(PLAYWRIGHT_MISSING_TEXT);
  return loaded.chromium;
}

/** Returns a Playwright selector for a user-facing target (P016-06 owns policy). */
export type TargetResolver = (target: string) => string;

export interface PlaywrightRuntime {
  readonly identity: BrowserSessionIdentity;
  readonly playwright_version: string;
  readonly browser_version: string;
  readonly executable_path: string;
  executeAction(
    request: BrowserActionRequest,
    resolveTarget: TargetResolver,
  ): Promise<BrowserActionResponse>;
  executeAssertion(
    request: BrowserAssertionRequest,
  ): Promise<BrowserAssertionResponse>;
  executeTextAssertion(
    request: BrowserTextAssertionRequest,
    resolveTarget: TargetResolver,
  ): Promise<BrowserAssertionResponse>;
  readTargetText(
    request: Pick<
      BrowserActionRequest,
      "request_id" | "session_id" | "target" | "timeout_ms"
    >,
    resolveTarget: TargetResolver,
  ): Promise<string>;
  readInputValue(
    request: Pick<
      BrowserActionRequest,
      "request_id" | "session_id" | "target" | "timeout_ms"
    >,
    resolveTarget: TargetResolver,
  ): Promise<string>;
  isConnected(): boolean;
  currentUrl(): string;
  dispose(): Promise<void>;
}

export function loadedPlaywrightVersion(): unknown {
  const metadata = require("playwright/package.json") as {
    readonly version?: unknown;
  };
  return metadata.version;
}

/** Refuses any Playwright package except the exact authorized pin. */
export function assertPinnedPlaywrightVersion(actual: unknown): void {
  if (actual !== PINNED_PLAYWRIGHT_VERSION) {
    throw new Error(
      `refusing Playwright ${String(actual)}: this wedge pins exactly ${PINNED_PLAYWRIGHT_VERSION}`,
    );
  }
}

export const SUPPORTED_BROWSER_CHANNELS = ["chromium", "msedge"] as const;
export type SupportedBrowserChannelV1 = (typeof SUPPORTED_BROWSER_CHANNELS)[number];

export interface BrowserLaunchTargetV1 {
  readonly executablePath: string;
  readonly launchChannel?: "msedge";
  readonly source: "playwright_bundled" | "system_msedge";
}

function defaultIsRegularBrowserBinaryV1(candidatePath: string): boolean {
  const st = lstatSync(candidatePath, { bigint: true, throwIfNoEntry: false });
  return st !== undefined && !st.isSymbolicLink() && st.isFile();
}

/**
 * Resolves the browser binary to launch while always preserving `chromiumSandbox: true`:
 * prefers Playwright's bundled Chromium when present, and falls back to signed Microsoft Edge
 * on Windows (`channel: "msedge"`) when Playwright's local Chromium download is absent or
 * `ASCOUT_BROWSER_CHANNEL=msedge` is set.
 */
export function resolveBrowserLaunchTargetV1(
  loadedPw: typeof import("playwright") | null = playwright,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly isRegularFileFn?: (candidatePath: string) => boolean;
  } = {},
): BrowserLaunchTargetV1 {
  const chromium = chromiumOrThrowV1(loadedPw);
  assertPinnedPlaywrightVersion(loadedPlaywrightVersion());
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const isRegularFile = options.isRegularFileFn ?? defaultIsRegularBrowserBinaryV1;

  const rawChannel = env.ASCOUT_BROWSER_CHANNEL?.trim();
  if (rawChannel !== undefined && rawChannel !== "" && rawChannel !== "chromium" && rawChannel !== "msedge") {
    throw new Error(`Unsupported ASCOUT_BROWSER_CHANNEL: "${rawChannel}"; expected "chromium" or "msedge".`);
  }

  const bundledPath = chromium.executablePath();
  if (rawChannel !== "msedge" && isRegularFile(bundledPath)) {
    return { executablePath: bundledPath, source: "playwright_bundled" };
  }
  if (rawChannel === "chromium") {
    throw new Error(
      `Chromium for Playwright ${PINNED_PLAYWRIGHT_VERSION} is not installed; install it with \`npx playwright install chromium\``,
    );
  }

  if (platform === "win32") {
    const prefixes = [
      env["PROGRAMFILES(X86)"],
      env.PROGRAMFILES,
      "C:\\Program Files (x86)",
      "C:\\Program Files",
    ].filter((value): value is string => typeof value === "string" && value.trim().length > 0);
    const seen = new Set<string>();
    for (const prefix of prefixes) {
      const candidate = win32Path.join(prefix, "Microsoft", "Edge", "Application", "msedge.exe");
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      if (isRegularFile(candidate)) {
        return { executablePath: candidate, launchChannel: "msedge", source: "system_msedge" };
      }
    }
  }

  throw new Error(
    `Chromium for Playwright ${PINNED_PLAYWRIGHT_VERSION} is not installed; install it with \`npx playwright install chromium\``,
  );
}

export function buildPlaywrightLaunchOptionsV1(
  target: BrowserLaunchTargetV1,
  options: { readonly headless: boolean } | null,
): { readonly headless: boolean; readonly chromiumSandbox: true; readonly channel?: "msedge" } {
  return {
    headless: options?.headless ?? true,
    // Playwright launches Chromium with --no-sandbox unless told otherwise. A renderer exploit
    // on a page under test must stay inside the sandbox, not run as the developer.
    chromiumSandbox: true,
    ...(target.launchChannel === undefined ? {} : { channel: target.launchChannel }),
  };
}

/**
 * Returns the pinned Chromium build's executable, or fails when it is missing. It never installs
 * one: that downloads hundreds of megabytes, can run apt through sudo on Linux, and blocks the
 * event loop for minutes, so it is an explicit developer step, as CI already does.
 */
export function ensureChromiumInstalled(
  loadedPw: typeof import("playwright") | null = playwright,
): string {
  const executablePath = chromiumOrThrowV1(loadedPw).executablePath();
  if (!existsSync(executablePath)) {
    throw new Error(
      `Chromium for Playwright ${PINNED_PLAYWRIGHT_VERSION} is not installed; install it with \`npx playwright install chromium\``,
    );
  }
  return executablePath;
}

function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  const line = text.split("\n")[0] ?? "";
  return line.length > 500 ? `${line.slice(0, 500)}…` : line;
}

/**
 * Pure mapping from a Playwright library failure to a contract status.
 * TimeoutError becomes `timeout`; everything else becomes `failed`.
 * Nothing here throws and nothing passes silently.
 */
export function mapPlaywrightError(error: unknown): {
  readonly status: "timeout" | "failed";
  readonly code: string;
  readonly message: string;
} {
  const name = error instanceof Error ? error.name : "";
  if (name === "TimeoutError") {
    return {
      code: "E_TIMEOUT",
      message: firstLine(error),
      status: "timeout",
    };
  }
  return {
    code: "E_ACTION_FAILED",
    message: firstLine(error),
    status: "failed",
  };
}

const VALUE_REQUIRED_KINDS = new Set(["fill", "type", "select", "press"]);

/**
 * Pure semantic check: kinds that set a value refuse null values with a
 * visible code instead of executing a meaningless action.
 */
export function actionSemanticError(
  kind: string,
  value: string | null,
): { readonly code: string; readonly message: string } | null {
  if (value === null && VALUE_REQUIRED_KINDS.has(kind)) {
    return {
      code: "E_MISSING_VALUE",
      message: `${kind} requires a value`,
    };
  }
  return null;
}

/**
 * Resolves a navigate target against the session origin. Execution is limited to that origin,
 * so a target that resolves anywhere else, or carries credentials, is null and is refused.
 */
export function resolveNavigateTarget(
  application_origin: string,
  target: string,
): string | null {
  let resolved: URL;
  try {
    resolved = new URL(target, application_origin);
  } catch {
    return null;
  }
  if (resolved.origin !== new URL(application_origin).origin) return null;
  if (resolved.username !== "" || resolved.password !== "") return null;
  return resolved.href;
}

/**
 * Default-deny origin guard: returns true (blocked) for every URL outside the session origin.
 * Allows only `about:blank`, `data:`, same-origin `blob:`, same-origin `http:`/`https:`, and
 * matching-scheme same-host `ws:`/`wss:`. Every other scheme (including `file:`, `ftp:`,
 * `javascript:`, and cross-origin `blob:`/`ws:`) is treated as off-origin and refused.
 */
export function isOffOriginRequest(application_origin: string, url: string): boolean {
  if (url === "about:blank") return false;
  let parsed: URL;
  let app: URL;
  try {
    parsed = new URL(url);
    app = new URL(application_origin);
  } catch {
    return true;
  }
  if (app.protocol !== "http:" && app.protocol !== "https:") return true;
  if (parsed.protocol === "data:") return false;
  if (parsed.protocol === "blob:") {
    let inner: URL;
    try {
      inner = new URL(parsed.pathname);
    } catch {
      return true;
    }
    return inner.origin !== app.origin;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return parsed.origin !== app.origin;
  }
  if (parsed.protocol === "ws:" || parsed.protocol === "wss:") {
    const expectedWsProtocol = app.protocol === "https:" ? "wss:" : "ws:";
    return parsed.protocol !== expectedWsProtocol || parsed.host !== app.host;
  }
  return true;
}

const MAX_ORIGIN_GUARD_REDIRECTS = 10;
const HTTP_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const STRIP_ON_GET_REDIRECT_HEADERS = new Set([
  "content-encoding",
  "content-language",
  "content-length",
  "content-location",
  "content-type",
]);

function stripEntityHeadersForGetRedirect(headers: Record<string, string>): Record<string, string> {
  const filtered: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!STRIP_ON_GET_REDIRECT_HEADERS.has(k.toLowerCase())) {
      filtered[k] = v;
    }
  }
  return filtered;
}

/**
 * Installs Playwright HTTP/HTTPS route and WebSocket route interception so neither subresources,
 * server-side HTTP 30x redirects, Service Workers, nor WebSocket connections can leave `applicationOrigin`.
 * Terminal responses are fulfilled directly without issuing synthetic redirects back to Chromium,
 * preventing `redirectedFrom()` route bypasses (TOCTOU) and duplicate stateful/POST fetches.
 */
export async function installContextOriginGuardV1(
  context: Pick<BrowserContext, "route" | "routeWebSocket" | "request">,
  applicationOrigin: string,
  onBlocked?: (url: string) => void,
  onNavigationResolved?: (requestedUrl: string, finalUrl: string) => void,
): Promise<void> {
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = request.url();
    if (isOffOriginRequest(applicationOrigin, url)) {
      onBlocked?.(url);
      await route.abort("blockedbyclient");
      return;
    }
    if ((!url.startsWith("http:") && !url.startsWith("https:")) || typeof route.fetch !== "function") {
      await route.continue();
      return;
    }
    let currentUrl = url;
    let downgradedToGet = false;
    let currentMethod = request.method().toUpperCase();
    for (let hops = 0; ; hops += 1) {
      let res;
      try {
        res = downgradedToGet
          ? await context.request.fetch(currentUrl, {
              method: "GET",
              headers: stripEntityHeadersForGetRedirect(request.headers()),
              maxRedirects: 0,
            })
          : await route.fetch({
              url: currentUrl,
              maxRedirects: 0,
            });
      } catch {
        await route.abort("failed");
        return;
      }
      const status = res.status();
      const loc = HTTP_REDIRECT_STATUSES.has(status) ? res.headers().location : undefined;
      if (loc === undefined) {
        if (request.isNavigationRequest()) {
          onNavigationResolved?.(url, currentUrl);
        }
        await route.fulfill({ response: res });
        return;
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(loc, currentUrl).href;
      } catch {
        await res.dispose();
        onBlocked?.(loc);
        await route.abort("blockedbyclient");
        return;
      }
      await res.dispose();
      if (
        (!nextUrl.startsWith("http:") && !nextUrl.startsWith("https:")) ||
        isOffOriginRequest(applicationOrigin, nextUrl)
      ) {
        onBlocked?.(nextUrl);
        await route.abort("blockedbyclient");
        return;
      }
      if (hops >= MAX_ORIGIN_GUARD_REDIRECTS) {
        await route.abort("failed");
        return;
      }
      if (
        (status === 303 && currentMethod !== "GET" && currentMethod !== "HEAD") ||
        ((status === 301 || status === 302) && currentMethod === "POST")
      ) {
        downgradedToGet = true;
        currentMethod = "GET";
      }
      currentUrl = nextUrl;
    }
  });
  await context.routeWebSocket(/.*/, async (ws) => {
    const url = ws.url();
    if (isOffOriginRequest(applicationOrigin, url)) {
      onBlocked?.(url);
      await ws.close({ code: 1008, reason: "blockedbyclient" });
      return;
    }
    ws.connectToServer();
  });
}

const CONSOLE_CLEAN_STATEMENTS = new Set([
  "no console errors observed",
  "no uncaught page error is observed",
]);

async function runAction(
  page: Page,
  request: BrowserActionRequest,
  resolveTarget: TargetResolver,
): Promise<void> {
  const locator = (target: string) => page.locator(resolveTarget(target));
  switch (request.kind) {
    case "navigate": {
      await page.goto(request.target, {
        timeout: request.timeout_ms,
        waitUntil: "load",
      });
      return;
    }
    case "click": {
      await locator(request.target).click({ timeout: request.timeout_ms });
      return;
    }
    case "fill": {
      await locator(request.target).fill(request.value ?? "", {
        timeout: request.timeout_ms,
      });
      return;
    }
    case "type": {
      await locator(request.target).pressSequentially(request.value ?? "", {
        timeout: request.timeout_ms,
      });
      return;
    }
    case "press": {
      await locator(request.target).press(request.value ?? "", {
        timeout: request.timeout_ms,
      });
      return;
    }
    case "select": {
      await locator(request.target).selectOption(request.value ?? "", {
        timeout: request.timeout_ms,
      });
      return;
    }
    case "wait_for_navigation": {
      await page.waitForURL(request.target, {
        timeout: request.timeout_ms,
        waitUntil: "load",
      });
      return;
    }
    case "assert": {
      await locator(request.target).waitFor({
        state: "visible",
        timeout: request.timeout_ms,
      });
      return;
    }
  }
}

/**
 * Launches a qualified session: exact-pin enforcement, Chromium
 * provisioning check, fresh browser, fresh BrowserContext, one page, and
 * console/page-error listeners for the constrained assertion subset.
 */
export async function launchPlaywrightSession(
  session: BrowserSessionIdentity,
  options: { readonly headless: boolean } | null,
): Promise<PlaywrightRuntime> {
  // First, so a missing engine says so plainly instead of failing inside the version check.
  const chromium = chromiumOrThrowV1(playwright);
  const target = resolveBrowserLaunchTargetV1(playwright);
  const executable_path = target.executablePath;
  const browser: Browser = await chromium.launch(buildPlaywrightLaunchOptionsV1(target, options));
  let browser_version: string;
  let context: BrowserContext;
  let page: Page;
  const consoleErrors: string[] = [];
  try {
    browser_version = browser.version();
    context = await browser.newContext({ serviceWorkers: "block" });
    // Redirects, subresources, and WebSockets included: nothing outside the session origin loads.
    await installContextOriginGuardV1(context, session.application_origin);
    page = await context.newPage();
    page.on("console", (message) => {
      if (message.type() === "error") {
        consoleErrors.push(message.text());
      }
    });
    page.on("pageerror", (error) => {
      consoleErrors.push(error instanceof Error ? error.message : String(error));
    });
  } catch (error) {
    try {
      await browser.close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "browser startup and cleanup failed");
    }
    throw error;
  }
  let disposed = false;
  let disposal: Promise<void> | null = null;
  const requireActive = (): void => {
    if (disposed || !browser.isConnected()) {
      throw new Error("browser session is disposed");
    }
  };
  const now = (): number => Date.now();

  const runtime: PlaywrightRuntime = {
    browser_version,
    dispose: (): Promise<void> => {
      if (disposal !== null) {
        return disposal;
      }
      disposed = true;
      disposal = Promise.resolve().then(async () => {
        const errors: unknown[] = [];
        try {
          await context.close();
        } catch (error) {
          errors.push(error);
        }
        try {
          await browser.close();
        } catch (error) {
          errors.push(error);
        }
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, "browser cleanup failed");
      });
      return disposal;
    },
    executable_path,
    executeAction: async (
      request: BrowserActionRequest,
      resolveTarget: TargetResolver,
    ): Promise<BrowserActionResponse> => {
      requireActive();
      if (request.session_id !== session.session_id) {
        throw new TypeError("action request is not bound to this session");
      }
      const started = now();
      const semantic = actionSemanticError(request.kind, request.value);
      if (semantic !== null) {
        return createActionResponse({
          duration_ms: now() - started,
          error: semantic,
          evidence_refs: [],
          request_id: request.request_id,
          session_id: session.session_id,
          source_identity: session.source_identity,
          status: "refused",
        });
      }
      const navigateTarget = request.kind === "navigate"
        ? resolveNavigateTarget(session.application_origin, request.target)
        : null;
      if (request.kind === "navigate" && navigateTarget === null) {
        return createActionResponse({
          duration_ms: now() - started,
          error: { code: "E_OFF_ORIGIN", message: "navigate target is outside the session origin" },
          evidence_refs: [],
          request_id: request.request_id,
          session_id: session.session_id,
          source_identity: session.source_identity,
          status: "refused",
        });
      }
      const effective = navigateTarget === null ? request : { ...request, target: navigateTarget };
      try {
        await runAction(page, effective, resolveTarget);
        return createActionResponse({
          duration_ms: now() - started,
          error: null,
          evidence_refs: [],
          request_id: request.request_id,
          session_id: session.session_id,
          source_identity: session.source_identity,
          status: "ok",
        });
      } catch (error) {
        const mapped = mapPlaywrightError(error);
        return createActionResponse({
          duration_ms: now() - started,
          error: { code: mapped.code, message: mapped.message },
          evidence_refs: [],
          request_id: request.request_id,
          session_id: session.session_id,
          source_identity: session.source_identity,
          status: mapped.status,
        });
      }
    },
    executeAssertion: async (
      request: BrowserAssertionRequest,
    ): Promise<BrowserAssertionResponse> => {
      requireActive();
      if (request.session_id !== session.session_id) {
        throw new TypeError("assertion request is not bound to this session");
      }
      const started = now();
      if (
        request.kind !== "console" ||
        !CONSOLE_CLEAN_STATEMENTS.has(request.statement)
      ) {
        return createAssertionResponse({
          duration_ms: now() - started,
          error: {
            code: "E_ASSERTION_KIND_DEFERRED",
            message: `assertion kind ${request.kind} evaluates with P016-05 oracle records`,
          },
          evidence_refs: [],
          oracle_ref: null,
          request_id: request.request_id,
          session_id: session.session_id,
          source_identity: session.source_identity,
          status: "unavailable",
        });
      }
      if (consoleErrors.length > 0) {
        const first = consoleErrors[0] ?? "";
        return createAssertionResponse({
          duration_ms: now() - started,
          error: {
            code: "E_CONSOLE_ERROR",
            message:
              first.length > 300 ? `${first.slice(0, 300)}…` : first,
          },
          evidence_refs: [],
          oracle_ref: null,
          request_id: request.request_id,
          session_id: session.session_id,
          source_identity: session.source_identity,
          status: "failed",
        });
      }
      return createAssertionResponse({
        duration_ms: now() - started,
        error: null,
        evidence_refs: [],
        oracle_ref: null,
        request_id: request.request_id,
        session_id: session.session_id,
        source_identity: session.source_identity,
        status: "passed",
      });
    },
    executeTextAssertion: async (
      raw: BrowserTextAssertionRequest,
      resolveTarget: TargetResolver,
    ): Promise<BrowserAssertionResponse> => {
      const started = performance.now();
      requireActive();
      const request = createTextAssertionRequest(raw);
      if (
        request.session_id !== session.session_id ||
        request.source_identity !== session.source_identity
      ) {
        throw new TypeError("text assertion request is not bound to this session and source");
      }
      const deadline = started + request.timeout_ms;
      const remaining = (): number => {
        const budget = deadline - performance.now();
        if (budget <= 0) {
          const error = new Error("text assertion deadline exceeded");
          error.name = "TimeoutError";
          throw error;
        }
        return budget;
      };
      const respond = (
        status: BrowserAssertionResponse["status"],
        error: BrowserAssertionResponse["error"],
      ): BrowserAssertionResponse => createAssertionResponse({
        duration_ms: performance.now() - started,
        error,
        evidence_refs: [],
        oracle_ref: null,
        request_id: request.request_id,
        session_id: session.session_id,
        source_identity: session.source_identity,
        status,
      });
      try {
        const text = await runtime.readTargetText({
          request_id: request.request_id,
          session_id: request.session_id,
          target: request.target,
          timeout_ms: remaining(),
        }, resolveTarget);
        requireActive();
        remaining();
        const matches = text === request.expected_text;
        remaining();
        return matches
          ? respond("passed", null)
          : respond("failed", {
              code: "E_TEXT_MISMATCH",
              message: "target text does not equal the expected literal text",
            });
      } catch (error) {
        const mapped = mapPlaywrightError(error);
        return respond(mapped.status, { code: mapped.code, message: mapped.message });
      }
    },
    identity: session,
    currentUrl: (): string => {
      requireActive();
      return page.url();
    },
    isConnected: (): boolean => !disposed && browser.isConnected(),
    playwright_version: PINNED_PLAYWRIGHT_VERSION,
    readInputValue: async (
      request: Pick<
        BrowserActionRequest,
        "request_id" | "session_id" | "target" | "timeout_ms"
      >,
      resolveTarget: TargetResolver,
    ): Promise<string> => {
      requireActive();
      if (request.session_id !== session.session_id) {
        throw new TypeError("read request is not bound to this session");
      }
      return await page
        .locator(resolveTarget(request.target))
        .inputValue({ timeout: request.timeout_ms });
    },
    readTargetText: async (
      request: Pick<
        BrowserActionRequest,
        "request_id" | "session_id" | "target" | "timeout_ms"
      >,
      resolveTarget: TargetResolver,
    ): Promise<string> => {
      requireActive();
      if (request.session_id !== session.session_id) {
        throw new TypeError("read request is not bound to this session");
      }
      const deadline = performance.now() + request.timeout_ms;
      const selector = resolveTarget(request.target);
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        const error = new Error("text read deadline exceeded during target resolution");
        error.name = "TimeoutError";
        throw error;
      }
      const text = await page
        .locator(selector)
        .textContent({ timeout: remaining });
      if (text === null) {
        throw new Error("read target produced no text");
      }
      return text;
    },
  };
  return runtime;
}
