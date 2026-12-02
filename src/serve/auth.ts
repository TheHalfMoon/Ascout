import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

export const ASCOUT_SESSION_COOKIE_NAME = "ascout_session";
export const MAX_SERVE_JSON_BODY_BYTES = 16 * 1024;
const LOOPBACK_HOST_HEADER = /^127\.0\.0\.1(?::([1-9][0-9]{0,4}))?$/u;
const FORBIDDEN_QUERY_CREDENTIALS = new Set([
  "token",
  "code",
  "csrf",
  "csrf_token",
  "session",
  "pairing_code",
]);

export interface ServeSessionStateV1 {
  readonly sessionId: string;
  readonly csrfToken: string;
}

/**
 * Constant-time UTF-8 comparison rejecting unequal lengths without early byte exits.
 */
export function safeEqualUtf8V1(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.byteLength !== rightBuf.byteLength) {
    return false;
  }
  return timingSafeEqual(leftBuf, rightBuf);
}

/**
 * Accepts only explicit `127.0.0.1` Host headers matching the listening port (mitigating DNS rebinding).
 */
export function isValidLoopbackHostHeaderV1(
  hostHeader: string | undefined,
  expectedPort?: number,
): boolean {
  if (hostHeader === undefined) {
    return false;
  }
  const match = LOOPBACK_HOST_HEADER.exec(hostHeader);
  if (match === null) {
    return false;
  }
  const port = match[1] === undefined ? 80 : Number(match[1]);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  return expectedPort === undefined ? true : port === expectedPort;
}

/**
 * Detects forbidden URL query credentials (`?token=`, `?code=`, `?csrf=`, etc.) so secrets never
 * enter URLs or browser history.
 */
export function hasForbiddenQueryCredentialV1(rawUrl: string): boolean {
  const queryIdx = rawUrl.indexOf("?");
  if (queryIdx === -1) return false;
  const params = new URLSearchParams(rawUrl.slice(queryIdx + 1));
  for (const key of params.keys()) {
    if (FORBIDDEN_QUERY_CREDENTIALS.has(key.toLowerCase())) {
      return true;
    }
  }
  return false;
}

/**
 * Enforces same-origin requests across browser fetches: rejects mismatched `Origin`, mismatched
 * `Referer`, and cross-site `Sec-Fetch-Site` hints while permitting same-origin / CLI requests.
 */
export function isForbiddenCrossOriginRequestV1(
  headers: IncomingHttpHeaders,
  expectedOrigin: string,
): boolean {
  const originHeader = headers.origin;
  if (typeof originHeader === "string" && originHeader !== expectedOrigin) {
    return true;
  }
  const secFetchSite = headers["sec-fetch-site"];
  if (
    typeof secFetchSite === "string" &&
    secFetchSite !== "same-origin" &&
    secFetchSite !== "none"
  ) {
    return true;
  }
  const refererHeader = headers.referer;
  if (typeof refererHeader === "string" && refererHeader.length > 0) {
    try {
      if (new URL(refererHeader).origin !== expectedOrigin) {
        return true;
      }
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * Parses `ascout_session` cookie value from an HTTP `Cookie` header without leaking other cookies.
 */
export function extractSessionCookieV1(cookieHeader: string | undefined): string | null {
  if (cookieHeader === undefined || cookieHeader.length === 0) return null;
  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const name = part.slice(0, eqIdx).trim();
    if (name === ASCOUT_SESSION_COOKIE_NAME) {
      const value = part.slice(eqIdx + 1).trim();
      return /^[0-9a-f]{64}$/u.test(value) ? value : null;
    }
  }
  return null;
}

export interface ServeAuthManagerV1 {
  readonly pairingCode: string;
  readonly isPaired: () => boolean;
  readonly pair: (
    candidateCode: string,
  ) =>
    | { readonly ok: true; readonly session: ServeSessionStateV1; readonly setCookieHeader: string }
    | { readonly ok: false; readonly code: "ALREADY_PAIRED" | "INVALID_PAIRING_CODE" };
  readonly authenticateCookie: (cookieHeader: string | undefined) => ServeSessionStateV1 | null;
  readonly verifyCsrf: (session: ServeSessionStateV1, csrfHeader: string | string[] | undefined) => boolean;
}

/**
 * Manages single-use high-entropy loopback pairing codes and `HttpOnly; SameSite=Strict` sessions
 * paired with per-session CSRF tokens.
 */
export function createServeAuthManagerV1(
  initialPairingCode: string = randomBytes(32).toString("hex"),
): ServeAuthManagerV1 {
  let paired = false;
  let activeSession: ServeSessionStateV1 | null = null;

  return {
    pairingCode: initialPairingCode,
    isPaired: () => paired,
    pair(candidateCode: string) {
      if (paired) {
        return { ok: false, code: "ALREADY_PAIRED" };
      }
      if (!safeEqualUtf8V1(candidateCode, initialPairingCode)) {
        return { ok: false, code: "INVALID_PAIRING_CODE" };
      }
      paired = true;
      const sessionId = randomBytes(32).toString("hex");
      const csrfToken = randomBytes(32).toString("hex");
      activeSession = { sessionId, csrfToken };
      return {
        ok: true,
        session: activeSession,
        setCookieHeader: `${ASCOUT_SESSION_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Strict; Path=/`,
      };
    },
    authenticateCookie(cookieHeader: string | undefined): ServeSessionStateV1 | null {
      if (activeSession === null) return null;
      const candidate = extractSessionCookieV1(cookieHeader);
      if (candidate === null) return null;
      return safeEqualUtf8V1(candidate, activeSession.sessionId) ? activeSession : null;
    },
    verifyCsrf(session: ServeSessionStateV1, csrfHeader: string | string[] | undefined): boolean {
      if (typeof csrfHeader !== "string" || csrfHeader.length === 0) {
        return false;
      }
      return safeEqualUtf8V1(csrfHeader, session.csrfToken);
    },
  };
}
