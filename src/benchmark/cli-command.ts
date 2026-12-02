import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { sanitizeAssuranceErrorV1 } from "../assurance/verify/claim-verifier.js";
import { canonicalRepositoryRoot } from "../discovery.js";
import { writeAtomicSafeRegularFileV1 } from "../evidence/cas-store.js";
import { refuseUnsupportedRepository } from "../git.js";
import { escapeTerminalText } from "../terminal-text.js";
import {
  renderBenchmarkMarkdownV1,
  renderBenchmarkTerminalV1,
  runBenchmarkSuiteV1,
  type RunBenchmarkOptionsV1,
} from "./suite.js";

export type BenchmarkFormatV1 = "json" | "terminal" | "markdown";

export interface BenchmarkCommandOptionsV1 {
  readonly outPath?: string;
  readonly record: boolean;
  readonly format: BenchmarkFormatV1;
}

export class BenchmarkCliUsageError extends Error {
  override readonly name = "BenchmarkCliUsageError";
}

export function parseBenchmarkCliArgsV1(args: readonly string[]): BenchmarkCommandOptionsV1 {
  let outPath: string | undefined;
  let record = false;
  let format: BenchmarkFormatV1 | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--out") {
      if (outPath !== undefined) throw new BenchmarkCliUsageError("Duplicate --out flag for ascout benchmark.");
      const next = args[i + 1];
      if (next === undefined || next.trim() === "" || next.startsWith("-")) {
        throw new BenchmarkCliUsageError("--out requires a repository-relative file path.");
      }
      outPath = next;
      i += 1;
      continue;
    }
    if (arg === "--record") {
      if (record) throw new BenchmarkCliUsageError("Duplicate --record flag for ascout benchmark.");
      record = true;
      continue;
    }
    if (arg === "--format") {
      if (format !== undefined) throw new BenchmarkCliUsageError("Duplicate --format flag for ascout benchmark.");
      const next = args[i + 1];
      if (next !== "json" && next !== "terminal" && next !== "markdown") {
        throw new BenchmarkCliUsageError(
          `Unsupported benchmark format: ${escapeTerminalText(String(next ?? "(missing)"))}. Use json, terminal, or markdown.`,
        );
      }
      format = next;
      i += 1;
      continue;
    }
    throw new BenchmarkCliUsageError(`Unexpected option for ascout benchmark: ${escapeTerminalText(arg)}`);
  }

  return {
    ...(outPath === undefined ? {} : { outPath }),
    record,
    format: format ?? "terminal",
  };
}

export interface BenchmarkCliStreamsV1 {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

function isRestrictedInternalSegment(segment: string): boolean {
  const normalized = segment.replace(/[. ]+$/u, "").toLowerCase();
  return normalized === ".ascout" || normalized === ".git";
}

function resolveContainedOutputPathV1(canonicalRoot: string, rawOut: string): string {
  if (rawOut.length === 0 || rawOut.includes("\0") || isAbsolute(rawOut) || /^[A-Za-z]:/u.test(rawOut)) {
    throw new Error(`Benchmark --out path must be repository-relative: ${rawOut}`);
  }
  const lexicalRel = rawOut.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "");
  const parts = lexicalRel.split("/");
  if (parts.some((seg) => /^(?:\.\.?|)$/u.test(seg) || /^[A-Za-z]:/u.test(seg))) {
    throw new Error(`Benchmark --out path escapes repository root: ${rawOut}`);
  }
  if (parts.some((seg) => isRestrictedInternalSegment(seg))) {
    throw new Error(`Benchmark --out path must not target .ascout/ or .git/: ${lexicalRel}`);
  }

  let cur = canonicalRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]!);
    const st = lstatSync(cur, { bigint: true, throwIfNoEntry: false });
    if (st === undefined) {
      break;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`Benchmark --out must not traverse a symbolic link or junction: ${rawOut}`);
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw new Error(`Benchmark --out parent path is not a directory: ${rawOut}`);
    }
    if (i === parts.length - 1 && st.isDirectory()) {
      throw new Error(`Benchmark --out target path is a directory: ${rawOut}`);
    }
  }
  return resolve(canonicalRoot, lexicalRel);
}

/**
 * Executes `ascout benchmark`, optionally persists bounded contained `--out` files and `--record`
 * evidence manifests, and redacts any operational errors cleanly to `stderr` (exit 2).
 */
export async function runBenchmarkCommandV1(
  repoRoot: string,
  options: BenchmarkCommandOptionsV1,
  streams: BenchmarkCliStreamsV1,
  suiteOptions: RunBenchmarkOptionsV1 = {},
): Promise<number> {
  try {
    const canonicalRoot = canonicalRepositoryRoot(repoRoot);
    refuseUnsupportedRepository(canonicalRoot);
    if (options.outPath !== undefined) {
      resolveContainedOutputPathV1(canonicalRoot, options.outPath);
    }

    const report = await runBenchmarkSuiteV1(canonicalRoot, {
      ...suiteOptions,
      record: options.record,
    });

    const rendered =
      options.format === "json"
        ? `${JSON.stringify(report, null, 2)}\n`
        : options.format === "markdown"
          ? renderBenchmarkMarkdownV1(report)
          : `${renderBenchmarkTerminalV1(report)}\n`;

    if (options.outPath !== undefined) {
      // Re-validate immediately before atomic write to close symlink/junction swaps during execution.
      const outAbs = resolveContainedOutputPathV1(canonicalRoot, options.outPath);
      writeAtomicSafeRegularFileV1(outAbs, rendered);
    }

    if (options.format === "terminal") {
      streams.writeStderr(rendered);
    } else {
      streams.writeStdout(rendered);
    }
    return report.exit_code;
  } catch (error) {
    streams.writeStderr(`ascout benchmark: ${sanitizeAssuranceErrorV1(error, repoRoot)}\n`);
    return 2;
  }
}
