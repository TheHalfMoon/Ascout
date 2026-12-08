import { redactLocalPathFromError } from "../../command-functions.js";
import { canonicalRepositoryRoot } from "../../discovery.js";
import { writeAtomicSafeRegularFileV1 } from "../../evidence/cas-store.js";
import { generateCycloneDxSbomV1 } from "./supply-chain.js";

export type SbomFormatV1 = "cyclonedx" | "json";

export interface SbomCommandOptionsV1 {
  readonly format: SbomFormatV1;
  readonly outPath?: string;
}

export interface SbomCommandIoV1 {
  readonly writeStdout: (text: string) => void;
  readonly writeStderr: (text: string) => void;
}

/**
 * Parses CLI arguments for `ascout sbom [--format cyclonedx|json] [--out <path>]`.
 */
export function parseSbomCliArgsV1(args: readonly string[]): SbomCommandOptionsV1 {
  let format: SbomFormatV1 | undefined;
  let outPath: string | undefined;

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--format") {
      if (format !== undefined) {
        throw new Error("--format may be supplied only once.");
      }
      const next = args[i + 1];
      if (next !== "cyclonedx" && next !== "json") {
        throw new Error("--format requires 'cyclonedx' or 'json'.");
      }
      format = next;
      i += 1;
      continue;
    }
    if (token === "--out") {
      if (outPath !== undefined) {
        throw new Error("--out may be supplied only once.");
      }
      const next = args[i + 1];
      if (next === undefined || next.length === 0 || next.startsWith("-")) {
        throw new Error("--out requires a file path.");
      }
      outPath = next;
      i += 1;
      continue;
    }
    throw new Error(`Unknown argument for sbom: ${token}`);
  }

  return {
    format: format ?? "cyclonedx",
    ...(outPath === undefined ? {} : { outPath }),
  };
}

/**
 * Generates a CycloneDX 1.5 JSON SBOM from repository lockfiles and writes it atomically to
 * `--out <path>` or `stdout`, returning exit code `0` on success or `2` on operational errors.
 */
export function runSbomCommandV1(
  cwd: string,
  options: SbomCommandOptionsV1,
  io: SbomCommandIoV1,
  sbomOptions: { readonly timestamp?: string } = {},
): number {
  try {
    const root = canonicalRepositoryRoot(cwd);
    const sbom = generateCycloneDxSbomV1(root, sbomOptions);
    const jsonText = `${JSON.stringify(sbom, null, 2)}\n`;
    if (options.outPath !== undefined) {
      writeAtomicSafeRegularFileV1(options.outPath, jsonText);
    } else {
      io.writeStdout(jsonText);
    }
    return 0;
  } catch (error: unknown) {
    io.writeStderr(`ascout sbom: ${redactLocalPathFromError(error, cwd)}\n`);
    return 2;
  }
}
