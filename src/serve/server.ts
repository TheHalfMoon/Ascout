import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

import { configuredGitleaksPathV1 } from "../assurance/security/security-gitleaks.js";
import { sanitizeAssuranceErrorV1, sanitizeAssuranceTextV1 } from "../assurance/verify/claim-verifier.js";
import { composeSourceState, runCheck } from "../check.js";
import { computeSecurityV1 } from "../command-functions.js";
import { canonicalRepositoryRoot } from "../discovery.js";
import { getCasObjectV1 } from "../evidence/cas-store.js";
import {
  isValidEvidenceIdV1,
  listEvidenceManifestsV1,
  lookupEvidenceManifestV1,
  verifyEvidenceV1,
} from "../evidence/manifest.js";
import { refuseUnsupportedRepository } from "../git.js";
import { acquireRunLock, RunLockError } from "../lock.js";
import { evaluateReleaseReadinessV1 } from "../quality/release-command.js";
import { ASCOUT_PACKAGE_VERSION } from "../version.js";
import {
  createServeAuthManagerV1,
  hasForbiddenQueryCredentialV1,
  isForbiddenCrossOriginRequestV1,
  isValidLoopbackHostHeaderV1,
  MAX_SERVE_JSON_BODY_BYTES,
  type ServeAuthManagerV1,
} from "./auth.js";
import {
  STUDIO_CSP_HEADER_VALUE,
  STUDIO_CSS,
  STUDIO_INDEX_HTML,
  STUDIO_JS,
} from "./studio-ui.js";

export type ServeExecActionV1 = "security" | "release" | "check";
export const MAX_SERVE_JSON_RESPONSE_BYTES = 4 * 1024 * 1024;
export const MAX_SERVE_EVIDENCE_MANIFESTS = 500;
export const DEFAULT_SERVE_EXEC_TIMEOUT_MS = 120_000;

export interface ServeServerOptionsV1 {
  readonly root: string;
  readonly allowExec: boolean;
  readonly port: number;
  readonly pairingCode?: string;
  readonly gitleaksPath?: string | null;
  readonly signal?: AbortSignal;
  readonly execTimeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export interface ServeServerHandleV1 {
  readonly server: Server;
  readonly auth: ServeAuthManagerV1;
  readonly port: number;
  readonly origin: string;
  readonly close: () => Promise<void>;
}

class HttpRequestError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

function applySecurityHeadersV1(res: ServerResponse): void {
  res.setHeader("Content-Security-Policy", STUDIO_CSP_HEADER_VALUE);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
}

function decodeEvidenceRouteIdV1(rawSegment: string): string | null {
  try {
    return decodeURIComponent(rawSegment);
  } catch {
    return null;
  }
}

function sendJsonV1(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
  maxResponseBytes: number = MAX_SERVE_JSON_RESPONSE_BYTES,
): void {
  let encoded = `${JSON.stringify(body)}\n`;
  let finalStatus = statusCode;
  if (Buffer.byteLength(encoded, "utf8") > maxResponseBytes) {
    finalStatus = 413;
    encoded = `${JSON.stringify({ error: true, code: "RESPONSE_TOO_LARGE", message: `Response exceeds ${maxResponseBytes} byte limit.` })}\n`;
  } else if (extraHeaders !== undefined) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  res.statusCode = finalStatus;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(encoded);
}

function sendStaticAssetV1(res: ServerResponse, contentType: string, content: string): void {
  res.statusCode = 200;
  res.setHeader("Content-Type", contentType);
  res.end(content);
}

function requireJsonContentTypeV1(req: IncomingMessage): void {
  const ct = req.headers["content-type"];
  if (typeof ct !== "string") {
    throw new HttpRequestError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type: application/json is required.");
  }
  const mediaType = ct.split(";")[0]!.trim().toLowerCase();
  if (mediaType !== "application/json") {
    throw new HttpRequestError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type: application/json is required.");
  }
}

async function readBoundedJsonBodyV1(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const buf of req as AsyncIterable<Buffer>) {
    totalBytes += buf.byteLength;
    if (totalBytes > MAX_SERVE_JSON_BODY_BYTES) {
      throw new HttpRequestError(
        413,
        "PAYLOAD_TOO_LARGE",
        `Request body exceeds ${MAX_SERVE_JSON_BODY_BYTES} byte limit.`,
      );
    }
    chunks.push(buf);
  }
  const rawText = Buffer.concat(chunks).toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new HttpRequestError(400, "INVALID_JSON", "Request body must be valid JSON.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpRequestError(400, "INVALID_JSON", "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function sanitizeJsonValuesV1(value: unknown, repoRoot: string): unknown {
  if (typeof value === "string") {
    return sanitizeAssuranceTextV1(value, repoRoot);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValuesV1(item, repoRoot));
  }
  if (typeof value === "object" && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeJsonValuesV1(v, repoRoot);
    }
    return out;
  }
  return value;
}

/**
 * Starts the strictly `127.0.0.1`-bound Ascout Studio HTTP server with single-use pairing auth,
 * CSRF token validation, Host/Origin DNS-rebinding defenses, strict CSP, and `.ascout/run.lock`
 * serialization for optional `--allow-exec` verification actions.
 */
export async function startServeHttpServerV1(
  options: ServeServerOptionsV1,
): Promise<ServeServerHandleV1> {
  const canonicalRoot = canonicalRepositoryRoot(options.root);
  refuseUnsupportedRepository(canonicalRoot);
  composeSourceState(canonicalRoot);

  const auth = createServeAuthManagerV1(options.pairingCode);
  const gitleaksPath =
    options.gitleaksPath === undefined ? configuredGitleaksPathV1() : options.gitleaksPath;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_SERVE_JSON_RESPONSE_BYTES;
  const execTimeoutMs = options.execTimeoutMs ?? DEFAULT_SERVE_EXEC_TIMEOUT_MS;
  let boundPort = options.port;
  let expectedOrigin = `http://127.0.0.1:${boundPort}`;
  let inFlightExec = false;
  let activeExecController: AbortController | null = null;

  const replyJson = (
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Readonly<Record<string, string>>,
  ): void => {
    sendJsonV1(res, statusCode, body, extraHeaders, maxResponseBytes);
  };

  const replyError = (
    res: ServerResponse,
    statusCode: number,
    code: string,
    message: string,
  ): void => {
    replyJson(res, statusCode, { error: true, code, message });
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    applySecurityHeadersV1(res);

    if (!isValidLoopbackHostHeaderV1(req.headers.host, boundPort)) {
      replyError(res, 403, "FORBIDDEN_HOST", "Host header must target 127.0.0.1 matching the listening port.");
      return;
    }

    const rawUrl = req.url!;
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
      replyError(res, 400, "INVALID_REQUEST_TARGET", "Request target must be an origin-relative path.");
      return;
    }
    if (hasForbiddenQueryCredentialV1(rawUrl)) {
      replyError(
        res,
        400,
        "QUERY_CREDENTIAL_FORBIDDEN",
        "Credentials or pairing codes are forbidden in URL query strings.",
      );
      return;
    }

    const parsedUrl = new URL(rawUrl, expectedOrigin);
    const pathname = parsedUrl.pathname;
    const method = req.method!.toUpperCase();

    if (pathname === "/" && (method === "GET" || method === "HEAD")) {
      sendStaticAssetV1(res, "text/html; charset=utf-8", method === "HEAD" ? "" : STUDIO_INDEX_HTML);
      return;
    }
    if (pathname === "/studio.css" && (method === "GET" || method === "HEAD")) {
      sendStaticAssetV1(res, "text/css; charset=utf-8", method === "HEAD" ? "" : STUDIO_CSS);
      return;
    }
    if (pathname === "/studio.js" && (method === "GET" || method === "HEAD")) {
      sendStaticAssetV1(res, "application/javascript; charset=utf-8", method === "HEAD" ? "" : STUDIO_JS);
      return;
    }
    if (pathname === "/favicon.ico") {
      res.statusCode = 204;
      res.end();
      return;
    }

    if (!pathname.startsWith("/api/")) {
      replyError(res, 404, "NOT_FOUND", `Route not found: ${pathname}`);
      return;
    }

    if (isForbiddenCrossOriginRequestV1(req.headers, expectedOrigin)) {
      replyError(res, 403, "CROSS_ORIGIN_FORBIDDEN", "Cross-origin API requests are forbidden.");
      return;
    }

    if (pathname === "/api/session") {
      if (method !== "GET") {
        replyError(res, 405, "METHOD_NOT_ALLOWED", "GET is required for /api/session.");
        return;
      }
      const session = auth.authenticateCookie(req.headers.cookie);
      replyJson(res, 200, {
        authenticated: session !== null,
        paired: auth.isPaired(),
        allow_exec: options.allowExec,
        csrf_token: session === null ? null : session.csrfToken,
      });
      return;
    }

    if (pathname === "/api/pair") {
      if (method !== "POST") {
        replyError(res, 405, "METHOD_NOT_ALLOWED", "POST is required for /api/pair.");
        return;
      }
      requireJsonContentTypeV1(req);
      const body = await readBoundedJsonBodyV1(req);
      if (typeof body.code !== "string" || body.code.length === 0) {
        replyError(res, 400, "INVALID_PAIRING_REQUEST", "Expected non-empty string code.");
        return;
      }
      const outcome = auth.pair(body.code);
      if (!outcome.ok) {
        replyError(
          res,
          403,
          outcome.code,
          outcome.code === "ALREADY_PAIRED"
            ? "Pairing code has already been redeemed."
            : "Invalid pairing code.",
        );
        return;
      }
      replyJson(
        res,
        200,
        { paired: true, allow_exec: options.allowExec, csrf_token: outcome.session.csrfToken },
        { "Set-Cookie": outcome.setCookieHeader },
      );
      return;
    }

    const session = auth.authenticateCookie(req.headers.cookie);
    if (session === null) {
      replyError(res, 401, "UNAUTHORIZED", "Pair session via /api/pair before accessing API routes.");
      return;
    }

    if (pathname === "/api/overview" && method === "GET") {
      const source = composeSourceState(canonicalRoot);
      const listed = listEvidenceManifestsV1(canonicalRoot);
      const integrity = verifyEvidenceV1(canonicalRoot, "all");
      const release = await evaluateReleaseReadinessV1(canonicalRoot, { record: false });
      replyJson(res, 200, {
        ascout_version: ASCOUT_PACKAGE_VERSION,
        source,
        allow_exec: options.allowExec,
        evidence_count: listed.manifests.length,
        corrupt_count: listed.corrupt_files.length,
        integrity_status: integrity.status,
        release_verdict: release.verdict,
      });
      return;
    }

    if (pathname === "/api/evidence" && method === "GET") {
      const listed = listEvidenceManifestsV1(canonicalRoot);
      const integrity = verifyEvidenceV1(canonicalRoot, "all");
      replyJson(res, 200, {
        manifests: listed.manifests.slice(0, MAX_SERVE_EVIDENCE_MANIFESTS),
        total_manifests: listed.manifests.length,
        truncated: listed.manifests.length > MAX_SERVE_EVIDENCE_MANIFESTS,
        corrupt_files: listed.corrupt_files.map((f) => sanitizeAssuranceTextV1(f, canonicalRoot)),
        integrity,
      });
      return;
    }

    if (pathname.startsWith("/api/evidence/") && method === "GET") {
      const id = decodeEvidenceRouteIdV1(pathname.slice("/api/evidence/".length));
      if (id === null || (id !== "latest" && (!isValidEvidenceIdV1(id) || id.includes("..")))) {
        replyError(res, 400, "INVALID_EVIDENCE_ID", "Malformed or invalid evidence identifier.");
        return;
      }
      const lookup = lookupEvidenceManifestV1(canonicalRoot, id);
      if (lookup.state === "missing") {
        replyError(res, 404, "EVIDENCE_NOT_FOUND", `Evidence not found: ${sanitizeAssuranceTextV1(id, canonicalRoot)}`);
        return;
      }
      if (lookup.state === "corrupt") {
        replyError(res, 422, "EVIDENCE_CORRUPT", sanitizeAssuranceTextV1(lookup.reason, canonicalRoot));
        return;
      }
      const integrity = verifyEvidenceV1(canonicalRoot, id);
      const casPayload = getCasObjectV1(canonicalRoot, lookup.manifest.payload_sha256);
      let decodedPayload: unknown = null;
      if (casPayload.ok) {
        try {
          decodedPayload = JSON.parse(casPayload.bytes.toString("utf8"));
        } catch {
          decodedPayload = null;
        }
      }
      replyJson(res, 200, {
        manifest: lookup.manifest,
        integrity,
        payload: decodedPayload,
      });
      return;
    }

    if (pathname === "/api/release" && method === "GET") {
      const release = await evaluateReleaseReadinessV1(canonicalRoot, { record: false });
      replyJson(res, 200, release);
      return;
    }

    if (pathname === "/api/exec") {
      if (method !== "POST") {
        replyError(res, 405, "METHOD_NOT_ALLOWED", "POST is required for /api/exec.");
        return;
      }
      requireJsonContentTypeV1(req);
      if (!auth.verifyCsrf(session, req.headers["x-ascout-csrf"])) {
        replyError(res, 403, "INVALID_CSRF_TOKEN", "Missing or invalid X-Ascout-Csrf header.");
        return;
      }
      if (!options.allowExec) {
        replyError(
          res,
          403,
          "EXEC_DISABLED",
          "Execution is disabled in read-only mode; restart ascout serve with --allow-exec.",
        );
        return;
      }
      const body = await readBoundedJsonBodyV1(req);
      const action = body.action;
      if (action !== "security" && action !== "release" && action !== "check") {
        replyError(
          res,
          400,
          "UNSUPPORTED_EXEC_ACTION",
          "Unsupported action; allowed actions are security, release, check.",
        );
        return;
      }
      if (inFlightExec) {
        replyError(res, 409, "RUN_IN_PROGRESS", "Another verification run is already in progress.");
        return;
      }
      let execReply: { readonly status: number; readonly payload: unknown };
      inFlightExec = true;
      const execAc = new AbortController();
      activeExecController = execAc;
      const abortExec = (): void => execAc.abort();
      res.on("close", abortExec);
      options.signal?.addEventListener("abort", abortExec, { once: true });
      const execTimer = setTimeout(abortExec, execTimeoutMs);
      try {
        if (options.signal?.aborted === true) {
          abortExec();
        }
        if (execAc.signal.aborted) {
          throw new Error("Verification run aborted.");
        }
        if (action === "security") {
          const lock = await acquireRunLock(canonicalRoot);
          try {
            const sec = await computeSecurityV1(canonicalRoot, gitleaksPath, execAc.signal);
            execReply =
              sec.kind === "error"
                ? {
                    status: 500,
                    payload: {
                      error: true,
                      code: "EXEC_FAILED",
                      message: sanitizeAssuranceTextV1(sec.message, canonicalRoot),
                    },
                  }
                : {
                    status: 200,
                    payload: {
                      action: "security",
                      exit_code: sec.exit_code,
                      report: sanitizeJsonValuesV1(sec.report, canonicalRoot),
                    },
                  };
          } finally {
            await lock.release();
          }
        } else if (action === "release") {
          const release = await evaluateReleaseReadinessV1(canonicalRoot, { record: true });
          execReply = {
            status: 200,
            payload: {
              action: "release",
              exit_code: release.exit_code,
              report: release,
            },
          };
        } else {
          // Principle IV: Studio exec NEVER passes allowChangedCommandSurface=true.
          const outcome = await runCheck(canonicalRoot, {
            allowChangedCommandSurface: false,
            signal: execAc.signal,
          });
          execReply = {
            status: 200,
            payload: {
              action: "check",
              exit_code: outcome.receipt.summary.exit_code,
              run_id: outcome.receipt.run.run_id,
              completeness: outcome.receipt.summary.completeness,
              tasks: outcome.receipt.tasks.map((t) => ({
                task_type: t.task_type,
                status: t.status,
                reason_code: t.reason_code,
                execution_admission: t.execution_admission,
              })),
            },
          };
        }
        if (execAc.signal.aborted) {
          throw new Error("Verification run aborted.");
        }
      } catch (err) {
        if (err instanceof RunLockError && err.code === "run_lock_held") {
          execReply = {
            status: 409,
            payload: {
              error: true,
              code: "RUN_IN_PROGRESS",
              message: "Repository run lock (.ascout/run.lock) is currently held by another process.",
            },
          };
        } else if (execAc.signal.aborted) {
          execReply = {
            status: 504,
            payload: {
              error: true,
              code: "EXEC_ABORTED",
              message: "Verification run aborted or timed out.",
            },
          };
        } else {
          throw err;
        }
      } finally {
        clearTimeout(execTimer);
        res.off("close", abortExec);
        options.signal?.removeEventListener("abort", abortExec);
        activeExecController = null;
        inFlightExec = false;
      }
      if (!res.destroyed) {
        replyJson(res, execReply.status, execReply.payload);
      }
      return;
    }

    replyError(res, 404, "NOT_FOUND", `Route not found: ${pathname}`);
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      if (error instanceof HttpRequestError) {
        sendJsonV1(
          res,
          error.statusCode,
          { error: true, code: error.code, message: error.message },
          error.statusCode === 413 ? { Connection: "close" } : undefined,
          maxResponseBytes,
        );
        return;
      }
      replyError(res, 500, "INTERNAL_ERROR", sanitizeAssuranceErrorV1(error, canonicalRoot));
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onErr = (err: Error) => rejectListen(err);
    server.once("error", onErr);
    server.listen(options.port, "127.0.0.1", () => {
      server.removeListener("error", onErr);
      resolveListen();
    });
  });

  const addr = server.address() as { port: number };
  boundPort = addr.port;
  expectedOrigin = `http://127.0.0.1:${boundPort}`;

  const close = async (): Promise<void> => {
    activeExecController?.abort();
    server.closeAllConnections();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  };

  return {
    server,
    auth,
    port: boundPort,
    origin: expectedOrigin,
    close,
  };
}
