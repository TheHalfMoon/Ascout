import { allowlistedTaskEnvironmentV1, PASS_ENV_NAME } from "../assurance/containment/task-environment.js";
import { redactSecretMarkers } from "../browser/secret-markers.js";
import { composeSourceState } from "../check.js";
import { redactLocalPathFromError } from "../command-functions.js";
import { canonicalRepositoryRoot } from "../discovery.js";
import { redactEvidenceTextV1 } from "../evidence/cas-store.js";
import { refuseUnsupportedRepository } from "../git.js";
import { escapeTerminalText } from "../terminal-text.js";
import { ASCOUT_PACKAGE_VERSION } from "../version.js";
import {
  DEFAULT_RUNTIME_CONFIG_PATH,
  loadRuntimeConfigV1,
  renderRuntimeReportTerminalV1,
  runRuntimeSuiteV1,
  RUNTIME_REPORT_SCHEMA_VERSION,
  type RunRuntimeSuiteOptionsV1,
  type RuntimeReportV1,
} from "./runtime-monitor.js";

export type RuntimeOutputFormatV1 = "json" | "terminal";

export interface RuntimeCommandOptionsV1 {
  readonly configPath?: string;
  readonly allowChangedCommandSurface: boolean;
  readonly cleanEnv: boolean;
  readonly passEnv: readonly string[];
  readonly record: boolean;
  readonly format: RuntimeOutputFormatV1;
}

export class RuntimeCliUsageError extends Error {
  override readonly name = "RuntimeCliUsageError";
}

export function parseRuntimeCliArgsV1(args: readonly string[]): RuntimeCommandOptionsV1 {
  let configPath: string | undefined;
  let allowChangedCommandSurface = false;
  let cleanEnv = false;
  const passEnv: string[] = [];
  let record = false;
  let format: RuntimeOutputFormatV1 | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--config") {
      if (configPath !== undefined) throw new RuntimeCliUsageError("Duplicate --config flag for ascout runtime.");
      const next = args[i + 1];
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        throw new RuntimeCliUsageError("--config requires a repository-relative path.");
      }
      configPath = next;
      i += 1;
      continue;
    }
    if (arg === "--allow-changed-command-surface") {
      if (allowChangedCommandSurface) throw new RuntimeCliUsageError("Duplicate --allow-changed-command-surface flag.");
      allowChangedCommandSurface = true;
      continue;
    }
    if (arg === "--clean-env") {
      if (cleanEnv) throw new RuntimeCliUsageError("Duplicate --clean-env flag for ascout runtime.");
      cleanEnv = true;
      continue;
    }
    if (arg === "--pass-env") {
      const next = args[i + 1];
      if (next === undefined || !PASS_ENV_NAME.test(next)) {
        throw new RuntimeCliUsageError("--pass-env requires an environment variable name.");
      }
      passEnv.push(next);
      i += 1;
      continue;
    }
    if (arg === "--record") {
      if (record) throw new RuntimeCliUsageError("Duplicate --record flag for ascout runtime.");
      record = true;
      continue;
    }
    if (arg === "--format") {
      if (format !== undefined) throw new RuntimeCliUsageError("Duplicate --format flag for ascout runtime.");
      const next = args[i + 1];
      if (next !== "json" && next !== "terminal") {
        throw new RuntimeCliUsageError(`Unsupported runtime format: ${String(next)}. Use json or terminal.`);
      }
      format = next;
      i += 1;
      continue;
    }
    throw new RuntimeCliUsageError(`Unexpected option for ascout runtime: ${arg}`);
  }

  if (passEnv.length > 0 && !cleanEnv) {
    throw new RuntimeCliUsageError("--pass-env is valid only with --clean-env on ascout runtime.");
  }

  return {
    ...(configPath === undefined ? {} : { configPath }),
    allowChangedCommandSurface,
    cleanEnv,
    passEnv,
    record,
    format: format ?? "terminal",
  };
}

export interface RuntimeCliStreamsV1 {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

function sanitizeRuntimeStderrV1(error: unknown, repoRoot: string): string {
  const red = redactSecretMarkers(redactLocalPathFromError(error, repoRoot)).split("\n")[0]!;
  return escapeTerminalText(redactEvidenceTextV1(red, [], { repoRoot }).text);
}

/**
 * Executes `ascout runtime` with containment checks, optional `--clean-env` isolation,
 * loopback-only HTTP probing, bounded log inspection, and `--record` evidence persistence.
 */
export async function runRuntimeCommandV1(
  repoRoot: string,
  options: RuntimeCommandOptionsV1,
  streams: RuntimeCliStreamsV1,
  runnerOptions: RunRuntimeSuiteOptionsV1 = {},
): Promise<number> {
  const emitReport = (report: RuntimeReportV1): number => {
    if (options.format === "json") {
      streams.writeStdout(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      streams.writeStderr(`${renderRuntimeReportTerminalV1(report)}\n`);
    }
    return report.exit_code;
  };

  try {
    const canonicalRoot = canonicalRepositoryRoot(repoRoot);
    refuseUnsupportedRepository(canonicalRoot);

    const requestedPath = options.configPath ?? DEFAULT_RUNTIME_CONFIG_PATH;
    const loaded = loadRuntimeConfigV1(canonicalRoot, requestedPath);
    if (loaded.kind === "error") {
      streams.writeStderr(`ascout runtime: ${sanitizeRuntimeStderrV1(loaded.message, canonicalRoot)}\n`);
      return 2;
    }
    if (loaded.kind === "missing") {
      if (options.configPath !== undefined) {
        streams.writeStderr(
          `ascout runtime: config file not found: ${sanitizeRuntimeStderrV1(loaded.configPathRel, canonicalRoot)}\n`,
        );
        return 2;
      }
      const source = (runnerOptions.readSourceState ?? composeSourceState)(canonicalRoot);
      return emitReport({
        schema_version: RUNTIME_REPORT_SCHEMA_VERSION,
        kind: "runtime",
        ascout_version: ASCOUT_PACKAGE_VERSION,
        config_path: loaded.configPathRel,
        command_surface_changed: false,
        execution_admission: "normal",
        outcome: "INCOMPLETE",
        exit_code: 4,
        reason_code: "NO_RUNTIME_CONFIG",
        reason_text: `No ${DEFAULT_RUNTIME_CONFIG_PATH} found, so no runtime checks ran.`,
        source_identity: `${source.head_sha}:${source.tree_digest}`,
        cleanup_complete: false,
        startup_ms: 0,
        duration_ms: 0,
        restart_verified: null,
        matched_error_patterns: [],
        metrics: null,
        probes: [],
        stdout_preview: "",
        stderr_preview: "",
      });
    }

    const taskEnvironment =
      runnerOptions.taskEnvironment ??
      (options.cleanEnv ? allowlistedTaskEnvironmentV1(process.env, process.platform, options.passEnv) : undefined);

    const outcome = await runRuntimeSuiteV1(canonicalRoot, requestedPath, loaded.config, {
      ...runnerOptions,
      configSha256: loaded.configSha256,
      allowChangedCommandSurface: options.allowChangedCommandSurface,
      cleanEnv: options.cleanEnv,
      record: options.record,
      ...(taskEnvironment === undefined ? {} : { taskEnvironment }),
    });

    if (outcome.kind === "refused") {
      streams.writeStderr(
        `ascout runtime: ${escapeTerminalText(outcome.reason_code)}: ${sanitizeRuntimeStderrV1(outcome.reason_text, canonicalRoot)}\n`,
      );
      return 2;
    }

    return emitReport(outcome.report);
  } catch (error) {
    streams.writeStderr(`ascout runtime: ${sanitizeRuntimeStderrV1(error, repoRoot)}\n`);
    return 2;
  }
}
