import { sanitizeAssuranceErrorV1 } from "../assurance/verify/claim-verifier.js";
import { escapeTerminalText } from "../terminal-text.js";
import { startServeHttpServerV1, type ServeServerHandleV1 } from "./server.js";

export interface ServeCommandOptionsV1 {
  readonly host: "127.0.0.1";
  readonly port: number;
  readonly allowExec: boolean;
}

export class ServeCliUsageError extends Error {
  override readonly name = "ServeCliUsageError";
}

/**
 * Parses `ascout serve [--host 127.0.0.1] [--port <port>] [--allow-exec]`, strictly refusing any
 * non-`127.0.0.1` bind host at argument parse time so DNS-rebinding or network exposure cannot start.
 */
export function parseServeCliArgsV1(args: readonly string[]): ServeCommandOptionsV1 {
  let hostSeen = false;
  let port: number | undefined;
  let allowExec = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--host") {
      if (hostSeen) throw new ServeCliUsageError("Duplicate --host flag for ascout serve.");
      const next = args[i + 1];
      if (next !== "127.0.0.1") {
        throw new ServeCliUsageError(
          `ascout serve strictly requires --host 127.0.0.1 (refused ${escapeTerminalText(String(next ?? "(missing)"))}).`,
        );
      }
      hostSeen = true;
      i += 1;
      continue;
    }
    if (arg === "--port") {
      if (port !== undefined) throw new ServeCliUsageError("Duplicate --port flag for ascout serve.");
      const raw = args[i + 1];
      const parsed = raw !== undefined && /^\d+$/u.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new ServeCliUsageError(
          `Invalid port for ascout serve: ${escapeTerminalText(String(raw ?? "(missing)"))}. Use 0..65535.`,
        );
      }
      port = parsed;
      i += 1;
      continue;
    }
    if (arg === "--allow-exec") {
      if (allowExec) throw new ServeCliUsageError("Duplicate --allow-exec flag for ascout serve.");
      allowExec = true;
      continue;
    }
    throw new ServeCliUsageError(`Unexpected option for ascout serve: ${escapeTerminalText(arg)}`);
  }

  return {
    host: "127.0.0.1",
    port: port ?? 4321,
    allowExec,
  };
}

export interface ServeCliStreamsV1 {
  readonly writeStderr: (text: string) => void;
}

export interface RunServeRuntimeOptionsV1 {
  readonly signal?: AbortSignal;
  readonly pairingCode?: string;
  readonly onReady?: (handle: ServeServerHandleV1) => Promise<void> | void;
}

/**
 * Launches the `ascout serve` Studio HTTP listener on `127.0.0.1`, writing the single-use
 * pairing code exclusively to `stderr`, and shuts down cleanly on `AbortSignal` or `SIGINT`.
 */
export async function runServeCommandV1(
  repoRoot: string,
  options: ServeCommandOptionsV1,
  streams: ServeCliStreamsV1,
  runtimeOptions: RunServeRuntimeOptionsV1 = {},
): Promise<number> {
  let handle: ServeServerHandleV1;
  try {
    handle = await startServeHttpServerV1({
      root: repoRoot,
      allowExec: options.allowExec,
      port: options.port,
      ...(runtimeOptions.pairingCode === undefined ? {} : { pairingCode: runtimeOptions.pairingCode }),
      ...(runtimeOptions.signal === undefined ? {} : { signal: runtimeOptions.signal }),
    });
  } catch (error) {
    streams.writeStderr(`ascout serve: ${sanitizeAssuranceErrorV1(error, repoRoot)}\n`);
    return 2;
  }

  streams.writeStderr(
    [
      `Ascout Studio listening at ${handle.origin} (127.0.0.1 loopback-only, ${options.allowExec ? "--allow-exec enabled" : "read-only"})`,
      `Single-use pairing code: ${handle.auth.pairingCode}`,
    ].join("\n") + "\n",
  );

  try {
    if (runtimeOptions.onReady !== undefined) {
      await runtimeOptions.onReady(handle);
      return 0;
    }
    await new Promise<void>((resolveWait) => {
      const finish = () => {
        runtimeOptions.signal?.removeEventListener("abort", finish);
        process.off("SIGINT", finish);
        process.off("SIGTERM", finish);
        resolveWait();
      };
      if (runtimeOptions.signal?.aborted === true) {
        finish();
        return;
      }
      runtimeOptions.signal?.addEventListener("abort", finish, { once: true });
      process.once("SIGINT", finish);
      process.once("SIGTERM", finish);
    });
    return 0;
  } finally {
    await handle.close();
  }
}
