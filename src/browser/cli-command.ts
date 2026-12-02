import { canonicalRepositoryRoot } from "../discovery.js";
import { redactLocalPathFromError } from "../command-functions.js";
import { getCasObjectV1, redactEvidenceTextV1 } from "../evidence/cas-store.js";
import {
  captureEvidenceSourceIdentityV1,
  recordEvidenceV1,
  type EvidenceArtifactInputV1,
  type EvidenceSourceIdentityV1,
} from "../evidence/manifest.js";
import { escapeTerminalText } from "../terminal-text.js";
import { ASCOUT_PACKAGE_VERSION } from "../version.js";
import { redactSecretMarkers } from "./secret-markers.js";
import type {
  BrowserSuiteConfigV1,
  BrowserVerificationReportV1,
  RunBrowserSuiteOptionsV1,
} from "./journey-runner.js";

export type BrowserOutputFormatV1 = "json" | "terminal";

export interface BrowserCommandOptionsV1 {
  readonly configPath?: string;
  readonly url?: string;
  readonly allowRemoteOrigin: boolean;
  readonly record: boolean;
  readonly format: BrowserOutputFormatV1;
}

export class BrowserCliUsageError extends Error {
  override readonly name = "BrowserCliUsageError";
}

export function parseBrowserCliArgsV1(args: readonly string[]): BrowserCommandOptionsV1 {
  let configPath: string | undefined;
  let url: string | undefined;
  let allowRemoteOrigin = false;
  let record = false;
  let format: BrowserOutputFormatV1 | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--config") {
      if (configPath !== undefined) throw new BrowserCliUsageError("Duplicate --config flag for ascout browser.");
      const next = args[i + 1];
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        throw new BrowserCliUsageError("--config requires a path.");
      }
      configPath = next;
      i += 1;
      continue;
    }
    if (arg === "--url") {
      if (url !== undefined) throw new BrowserCliUsageError("Duplicate --url flag for ascout browser.");
      const next = args[i + 1];
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        throw new BrowserCliUsageError("--url requires an http(s) URL.");
      }
      url = next;
      i += 1;
      continue;
    }
    if (arg === "--allow-remote-origin") {
      if (allowRemoteOrigin) throw new BrowserCliUsageError("Duplicate --allow-remote-origin flag.");
      allowRemoteOrigin = true;
      continue;
    }
    if (arg === "--record") {
      if (record) throw new BrowserCliUsageError("Duplicate --record flag.");
      record = true;
      continue;
    }
    if (arg === "--format") {
      if (format !== undefined) throw new BrowserCliUsageError("Duplicate --format flag for ascout browser.");
      const next = args[i + 1];
      if (next !== "json" && next !== "terminal") {
        throw new BrowserCliUsageError(`Unsupported browser format: ${String(next ?? "(missing)")}. Use json or terminal.`);
      }
      format = next;
      i += 1;
      continue;
    }
    throw new BrowserCliUsageError(`Unexpected option for ascout browser: ${arg}`);
  }

  return {
    ...(configPath === undefined ? {} : { configPath }),
    ...(url === undefined ? {} : { url }),
    allowRemoteOrigin,
    record,
    format: format ?? "terminal",
  };
}

export interface BrowserCliStreamsV1 {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

/**
 * Collects stored CAS PNG screenshot artifacts for browser report digests so evidence manifests
 * preserve, verify, and export screenshot objects cleanly across lifecycle commands.
 */
export function collectRecordedBrowserArtifactsV1(
  repoRoot: string,
  digests: readonly string[],
): EvidenceArtifactInputV1[] {
  const artifacts: EvidenceArtifactInputV1[] = [];
  for (const digest of new Set(digests)) {
    const obj = getCasObjectV1(repoRoot, digest);
    if (!obj.ok) {
      throw new Error(`Recorded screenshot missing from CAS: ${digest}`);
    }
    artifacts.push({
      role: "screenshot",
      media_type: "image/png",
      content: obj.bytes,
      is_text: false,
    });
  }
  return artifacts;
}

/**
 * Executes `ascout browser` with strict loopback-only default origin protection, lazy Playwright
 * loading, CAS screenshot storage, and optional `--record` evidence manifest persistence.
 */
export async function runBrowserCommandV1(
  repoRoot: string,
  options: BrowserCommandOptionsV1,
  streams: BrowserCliStreamsV1,
  runnerOptions: RunBrowserSuiteOptionsV1 = {},
): Promise<number> {
  const sanitizeStderr = (text: string): string =>
    escapeTerminalText(
      redactEvidenceTextV1(redactLocalPathFromError(redactSecretMarkers(text), repoRoot), [], {
        repoRoot,
      }).text,
    );

  const emitOperationalError = (error: unknown): number => {
    const raw = error instanceof Error ? error.message : String(error);
    const first = raw.split("\n")[0]!;
    streams.writeStderr(`ascout browser: ${sanitizeStderr(first)}\n`);
    return 2;
  };

  let jr: typeof import("./journey-runner.js");
  try {
    jr = await (runnerOptions.loadJourneyRunner ?? (() => import("./journey-runner.js")))();
  } catch (error) {
    return emitOperationalError(error);
  }

  const emitReport = (report: BrowserVerificationReportV1): number => {
    if (options.format === "json") {
      streams.writeStdout(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      streams.writeStderr(`${jr.renderBrowserReportTerminalV1(report)}\n`);
    }
    return report.exit_code;
  };

  try {
    const canonicalRoot = canonicalRepositoryRoot(repoRoot);
    const captureEvidenceSource =
      runnerOptions.captureEvidenceSource ?? captureEvidenceSourceIdentityV1;
    const recordedStartSource: EvidenceSourceIdentityV1 | undefined = options.record
      ? captureEvidenceSource(canonicalRoot)
      : undefined;

    const finalizeReport = async (initialReport: BrowserVerificationReportV1): Promise<number> => {
      let report = initialReport;
      if (recordedStartSource !== undefined) {
        const artifacts = collectRecordedBrowserArtifactsV1(canonicalRoot, report.screenshot_digests);
        const manifest = await recordEvidenceV1(canonicalRoot, {
          kind: "browser",
          verdict: report.outcome,
          exit_code: report.exit_code,
          summary: report.reason_text,
          payload: report,
          source: recordedStartSource,
          ...(artifacts.length > 0 ? { artifacts } : {}),
        });
        report = { ...report, evidence_id: manifest.evidence_id };
      }
      return emitReport(report);
    };

    let suite: BrowserSuiteConfigV1;
    if (options.configPath !== undefined) {
      const loaded = jr.loadBrowserConfigV1(canonicalRoot, options.configPath);
      if (loaded.kind === "missing") {
        streams.writeStderr(
          `ascout browser: config file not found: ${sanitizeStderr(options.configPath)}\n`,
        );
        return 2;
      }
      if (loaded.kind === "error") {
        streams.writeStderr(
          `ascout browser: ${sanitizeStderr(loaded.message)}\n`,
        );
        return 2;
      }
      suite = options.url === undefined ? loaded.config : { ...loaded.config, origin: options.url };
    } else {
      const loaded = jr.loadBrowserConfigV1(canonicalRoot, jr.DEFAULT_BROWSER_CONFIG_PATH);
      if (loaded.kind === "error") {
        streams.writeStderr(
          `ascout browser: ${sanitizeStderr(loaded.message)}\n`,
        );
        return 2;
      }
      if (loaded.kind === "ok") {
        suite = options.url === undefined ? loaded.config : { ...loaded.config, origin: options.url };
      } else if (options.url !== undefined) {
        const originCheck = jr.validateBrowserOriginV1(options.url);
        if (!originCheck.ok) {
          streams.writeStderr(
            `ascout browser: ${sanitizeStderr(originCheck.message)}\n`,
          );
          return 2;
        }
        suite = jr.buildDefaultSmokeSuiteV1(options.url);
      } else {
        return await finalizeReport({
          schema_version: jr.BROWSER_REPORT_SCHEMA_VERSION,
          kind: "browser",
          ascout_version: ASCOUT_PACKAGE_VERSION,
          origin: "",
          origin_policy: options.allowRemoteOrigin ? "remote_explicitly_allowed" : "loopback_only",
          outcome: "INCOMPLETE",
          exit_code: 4,
          reason_code: "NO_BROWSER_CONFIG",
          reason_text: `No ${jr.DEFAULT_BROWSER_CONFIG_PATH} found and no --url specified, so no browser journeys ran.`,
          executed_count: 0,
          journeys: [],
          screenshot_digests: [],
        });
      }
    }

    const report = await jr.runBrowserSuiteV1(canonicalRoot, suite, {
      ...runnerOptions,
      allowRemoteOrigin: options.allowRemoteOrigin,
    });
    return await finalizeReport(report);
  } catch (error) {
    return emitOperationalError(error);
  }
}
