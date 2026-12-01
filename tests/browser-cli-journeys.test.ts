import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  BrowserCliUsageError,
  collectRecordedBrowserArtifactsV1,
  parseBrowserCliArgsV1,
  runBrowserCommandV1,
} from "../src/browser/cli-command.js";
import { createSessionIdentity } from "../src/browser/executor.js";
import {
  bindCandidateToPlaywrightV1,
  BrowserOperationalError,
  buildDefaultSmokeSuiteV1,
  formatBrowserErrorLineV1,
  launchVerifiedChromiumV1,
  loadBrowserConfigV1,
  parseBrowserStepConfigV1,
  parseBrowserSuiteConfigV1,
  renderBrowserReportTerminalV1,
  runBrowserSuiteV1,
  sanitizeBrowserTextV1,
  sanitizeBrowserUrlV1,
  validateBrowserOriginV1,
} from "../src/browser/journey-runner.js";
import { createLocatorCandidate } from "../src/browser/locators.js";
import { launchPlaywrightSession } from "../src/browser/playwright-adapter.js";
import {
  comparePngScreenshotsV1,
  decodePngRgbaV1,
} from "../src/browser/visual-diff.js";
import { parseCliArgs, runCli, usageText } from "../src/cli.js";
import { getCasObjectV1 } from "../src/evidence/cas-store.js";
import { listEvidenceManifestsV1, pruneEvidenceV1, verifyEvidenceV1 } from "../src/evidence/manifest.js";

const createdDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  createdDirs.push(dir);
  return dir;
}

function makeGitRepo(prefix = "ascout-p8a-"): string {
  const repo = makeTempDir(prefix);
  const git = (args: readonly string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git(["init", "-q"]);
  git(["config", "user.name", "Ascout Browser Test"]);
  git(["config", "user.email", "browser@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "README.md"), "# browser\n", "utf8");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  return repo;
}

/** Synthesizes a valid minimal PNG with configurable colorType (2 RGB or 6 RGBA) and scanline filter type (0..4). */
function makeSyntheticPng(
  width: number,
  height: number,
  colorType: 2 | 6,
  pixels: Uint8Array,
  filterType: 0 | 1 | 2 | 3 | 4 = 0,
): Buffer {
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = Buffer.alloc(height * (1 + stride));
  for (let y = 0; y < height; y += 1) {
    raw[y * (1 + stride)] = filterType;
    for (let x = 0; x < stride; x += 1) {
      const val = pixels[y * stride + x]!;
      const left = x >= bpp ? pixels[y * stride + x - bpp]! : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? pixels[(y - 1) * stride + x - bpp]! : 0;
      let encoded = val;
      if (filterType === 1) encoded = (val - left) & 0xff;
      else if (filterType === 2) encoded = (val - up) & 0xff;
      else if (filterType === 3) encoded = (val - ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pred = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        encoded = (val - pred) & 0xff;
      }
      raw[y * (1 + stride) + 1 + x] = encoded;
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const out = Buffer.alloc(12 + data.byteLength);
    out.writeUInt32BE(data.byteLength, 0);
    out.write(type, 4, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.byteLength)) >>> 0, 8 + data.byteLength);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    chunk("IHDR", ihdr),
    chunk("tEXt", Buffer.from("Comment\0ascout", "utf8")),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

afterEach(() => {
  vi.restoreAllMocks();
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("PR 8a — Ascout Browser (visual diff, origin policy, config, live Chromium journeys, CLI)", { timeout: 240_000 }, () => {
  it("decodes RGB/RGBA PNGs across all 5 filter types and computes deterministic pixel diffs with strict bounds", () => {
    const rgba2x2 = Uint8Array.from([
      15, 20, 30, 255, 20, 60, 70, 255,
      10, 100, 110, 255, 130, 140, 150, 255,
    ]);
    for (const filter of [0, 1, 2, 3, 4] as const) {
      const png = makeSyntheticPng(2, 2, 6, rgba2x2, filter);
      const decoded = decodePngRgbaV1(png);
      expect(decoded.width).toBe(2);
      expect(decoded.height).toBe(2);
      expect([...decoded.rgba]).toEqual([...rgba2x2]);
    }
    const rgb2x1 = Uint8Array.from([200, 100, 50, 10, 20, 30]);
    const rgbPng = makeSyntheticPng(2, 1, 2, rgb2x1, 0);
    const decodedRgb = decodePngRgbaV1(rgbPng);
    expect([...decodedRgb.rgba]).toEqual([200, 100, 50, 255, 10, 20, 30, 255]);

    const basePng = makeSyntheticPng(2, 2, 6, rgba2x2, 0);
    const sameDiff = comparePngScreenshotsV1(basePng, basePng);
    expect(sameDiff).toMatchObject({ status: "PASS", reason_code: "VISUAL_MATCH", changed_pixels: 0, diff_ratio: 0 });

    const altered = Uint8Array.from(rgba2x2);
    altered[0] = 250;
    const diffPng = makeSyntheticPng(2, 2, 6, altered, 0);
    const failedDiff = comparePngScreenshotsV1(basePng, diffPng, { channelTolerance: 4, maxDiffRatio: 0.1 });
    expect(failedDiff).toMatchObject({ status: "FAIL", reason_code: "VISUAL_DIFF_EXCEEDED", changed_pixels: 1, diff_ratio: 0.25 });

    const dimMismatch = comparePngScreenshotsV1(basePng, rgbPng);
    expect(dimMismatch).toMatchObject({ status: "FAIL", reason_code: "DIMENSION_MISMATCH" });

    expect(formatBrowserErrorLineV1(new Error("first\nsecond"))).toBe("first");
    expect(formatBrowserErrorLineV1("raw\nline")).toBe("raw");

    const invalid = comparePngScreenshotsV1(Buffer.from("not-a-png"), basePng);
    expect(invalid).toMatchObject({ status: "FAIL", reason_code: "INVALID_PNG" });

    // Decoder guard rails: too short, bad sig, truncated chunk, bad IHDR length, oversized pixels/IDAT, unknown filter, missing IEND, bad scanline len
    expect(() => decodePngRgbaV1(Buffer.alloc(10))).toThrow(/too short/u);
    expect(() => decodePngRgbaV1(Buffer.alloc(40, 1))).toThrow(/signature/u);
    expect(() => decodePngRgbaV1(basePng, { maxPixels: 1 })).toThrow(/Unsupported or oversized/u);
    expect(() => decodePngRgbaV1(basePng, { maxIdatBytes: 1 })).toThrow(/IDAT exceeds/u);

    const badSig = Buffer.from(basePng);
    badSig.writeUInt32BE(9999, 8);
    expect(() => decodePngRgbaV1(badSig)).toThrow(/Truncated/u);

    const badCrc = Buffer.from(basePng);
    badCrc[badCrc.byteLength - 1] = badCrc[badCrc.byteLength - 1]! ^ 0xff;
    expect(() => decodePngRgbaV1(badCrc)).toThrow(/CRC32 mismatch/u);

    const chunk = (type: string, data: Buffer) => {
      const b = Buffer.alloc(12 + data.byteLength);
      b.writeUInt32BE(data.byteLength, 0);
      b.write(type, 4, 4, "ascii");
      data.copy(b, 8);
      b.writeUInt32BE(crc32(b.subarray(4, 8 + data.byteLength)) >>> 0, 8 + data.byteLength);
      return b;
    };

    const badIhdrLen = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", Buffer.alloc(4)),
      Buffer.alloc(20),
    ]);
    expect(() => decodePngRgbaV1(badIhdrLen)).toThrow(/IHDR length/u);

    const missingIend = basePng.subarray(0, basePng.byteLength - 12);
    expect(() => decodePngRgbaV1(missingIend)).toThrow(/Incomplete/u);

    const badFilterRaw = Buffer.from([9, 0, 0, 0, 0]);
    const ihdr1x1 = Buffer.alloc(13);
    ihdr1x1.writeUInt32BE(1, 0);
    ihdr1x1.writeUInt32BE(1, 4);
    ihdr1x1[8] = 8;
    ihdr1x1[9] = 6;
    const wrongFirstChunk = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("tEXt", Buffer.from("bad", "utf8")),
      chunk("IHDR", ihdr1x1),
      chunk("IDAT", deflateSync(Buffer.from([0, 0, 0, 0, 0]))),
      chunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => decodePngRgbaV1(wrongFirstChunk)).toThrow(/first chunk/u);

    const duplicateIhdr = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr1x1),
      chunk("IHDR", ihdr1x1),
      chunk("IDAT", deflateSync(Buffer.from([0, 0, 0, 0, 0]))),
      chunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => decodePngRgbaV1(duplicateIhdr)).toThrow(/Duplicate PNG IHDR/u);

    const badFilterPng = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr1x1),
      chunk("IDAT", deflateSync(badFilterRaw)),
      chunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => decodePngRgbaV1(badFilterPng)).toThrow(/Unsupported PNG filter/u);

    // Non-zero pixel delta in 2000x1001 PNG must never round diff_ratio down to 0
    const ihdrHuge = Buffer.alloc(13);
    ihdrHuge.writeUInt32BE(2000, 0);
    ihdrHuge.writeUInt32BE(1001, 4);
    ihdrHuge[8] = 8;
    ihdrHuge[9] = 2;
    const scanHugeA = Buffer.alloc(1001 * (1 + 2000 * 3));
    const scanHugeB = Buffer.from(scanHugeA);
    scanHugeB[1] = 255;
    const makeRawChunkPng = (rawBuf: Buffer) =>
      Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk("IHDR", ihdrHuge),
        chunk("IDAT", deflateSync(rawBuf)),
        chunk("IEND", Buffer.alloc(0)),
      ]);
    const tinyDiff = comparePngScreenshotsV1(makeRawChunkPng(scanHugeA), makeRawChunkPng(scanHugeB), { maxDiffRatio: 0.01 });
    expect(tinyDiff).toMatchObject({ status: "PASS", changed_pixels: 1, diff_ratio: 0.000001 });

    const shortScanlinePng = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      chunk("IHDR", ihdr1x1),
      chunk("IDAT", deflateSync(Buffer.from([0, 1]))),
      chunk("IEND", Buffer.alloc(0)),
    ]);
    expect(() => decodePngRgbaV1(shortScanlinePng)).toThrow(/scanline length/u);
  });

  it("validates origins, config files, CLI arguments, and fail-closed refusal paths", async () => {
    expect(validateBrowserOriginV1("http://127.0.0.1:3000")).toEqual({ ok: true, origin: "http://127.0.0.1:3000", isLoopback: true });
    expect(validateBrowserOriginV1("http://localhost:8080")).toEqual({ ok: true, origin: "http://localhost:8080", isLoopback: true });
    expect(validateBrowserOriginV1("http://[::1]:4000")).toEqual({ ok: true, origin: "http://[::1]:4000", isLoopback: true });
    expect(validateBrowserOriginV1("https://example.invalid")).toEqual({ ok: true, origin: "https://example.invalid", isLoopback: false });
    expect(validateBrowserOriginV1("not-a-url").ok).toBe(false);
    expect(validateBrowserOriginV1("file:///etc/passwd").ok).toBe(false);
    expect(validateBrowserOriginV1("http://user:pass@127.0.0.1:3000").ok).toBe(false);

    // Config loader validation matrix (uses separate non-git dir for symlink config escape check)
    const cfgRepo = makeTempDir("ascout-bcfg-");
    expect(loadBrowserConfigV1(cfgRepo)).toEqual({ kind: "missing" });
    expect(loadBrowserConfigV1(cfgRepo, "../escape.json").kind).toBe("error");
    mkdirSync(join(cfgRepo, "dir-not-file"), { recursive: true });
    expect(loadBrowserConfigV1(cfgRepo, "dir-not-file").kind).toBe("error");
    writeFileSync(join(cfgRepo, "bad.json"), "{broken", "utf8");
    expect(loadBrowserConfigV1(cfgRepo, "bad.json").kind).toBe("error");
    writeFileSync(join(cfgRepo, "v2.json"), JSON.stringify({ version: 2, origin: "http://127.0.0.1:1", journeys: [] }), "utf8");
    expect(loadBrowserConfigV1(cfgRepo, "v2.json").kind).toBe("error");
    writeFileSync(join(cfgRepo, "empty.json"), JSON.stringify({ version: 1, origin: "http://127.0.0.1:1", journeys: [] }), "utf8");
    expect(loadBrowserConfigV1(cfgRepo, "empty.json").kind).toBe("error");
    writeFileSync(join(cfgRepo, "badj.json"), JSON.stringify({ version: 1, origin: "http://127.0.0.1:1", journeys: [{ id: "" }] }), "utf8");
    expect(loadBrowserConfigV1(cfgRepo, "badj.json").kind).toBe("error");
    writeFileSync(
      join(cfgRepo, "badvp.json"),
      JSON.stringify({ version: 1, origin: "http://127.0.0.1:1", journeys: [{ id: "j1", name: "n", start_path: "/", viewport: { width: 10, height: 10 }, steps: [{ kind: "screenshot" }] }] }),
      "utf8",
    );
    expect(loadBrowserConfigV1(cfgRepo, "badvp.json").kind).toBe("error");
    writeFileSync(
      join(cfgRepo, "badstep.json"),
      JSON.stringify({ version: 1, origin: "http://127.0.0.1:1", journeys: [{ id: "j1", name: "n", start_path: "/", steps: [{ kind: "invalid" }] }] }),
      "utf8",
    );
    expect(loadBrowserConfigV1(cfgRepo, "badstep.json").kind).toBe("error");
    writeFileSync(
      join(cfgRepo, "badloc.json"),
      JSON.stringify({ version: 1, origin: "http://127.0.0.1:1", journeys: [{ id: "j1", name: "n", start_path: "/", steps: [{ kind: "click", locator: [] }] }] }),
      "utf8",
    );
    expect(loadBrowserConfigV1(cfgRepo, "badloc.json").kind).toBe("error");
    writeFileSync(
      join(cfgRepo, "badloc2.json"),
      JSON.stringify({ version: 1, origin: "http://127.0.0.1:1", journeys: [{ id: "j1", name: "n", start_path: "/", steps: [{ kind: "click", locator: [{}] }] }] }),
      "utf8",
    );
    expect(loadBrowserConfigV1(cfgRepo, "badloc2.json").kind).toBe("error");

    const symOutside = makeTempDir("ascout-sym-outside-");
    writeFileSync(join(symOutside, "outside.json"), JSON.stringify({ version: 1, origin: "http://127.0.0.1:1", journeys: [] }), "utf8");
    symlinkSync(symOutside, join(cfgRepo, "sym-dir"), process.platform === "win32" ? "junction" : "dir");
    expect(loadBrowserConfigV1(cfgRepo, "sym-dir/outside.json")).toMatchObject({ kind: "error", message: expect.stringMatching(/escapes/u) });

    // Real Git repo for suite/command unit tests; write valid.json & bad.json here too
    const repo = makeGitRepo("ascout-bsuite-");
    writeFileSync(join(repo, "bad.json"), "{broken", "utf8");
    const validCfgJson = JSON.stringify({
      version: 1,
      origin: "http://127.0.0.1:3000",
      journeys: [
        {
          id: "j1",
          name: "Checkout",
          start_path: "/",
          viewport: { width: 800, height: 600 },
          steps: [
            {
              kind: "click",
              target: "Submit",
              locator: [{ strategy: "structural-fallback", value: "#submit", reason: "fallback id" }],
              timeout_ms: 5000,
            },
            { kind: "screenshot", baseline_screenshot: "base.png", max_diff_ratio: 0.02 },
          ],
        },
      ],
    });
    writeFileSync(join(cfgRepo, "valid.json"), validCfgJson, "utf8");
    writeFileSync(join(repo, "valid.json"), validCfgJson, "utf8");
    expect(loadBrowserConfigV1(cfgRepo, "valid.json").kind).toBe("ok");
    const valid = loadBrowserConfigV1(repo, "valid.json");
    expect(valid.kind).toBe("ok");

    // Non-loopback origin refused without --allow-remote-origin; origin-escaping start_path refused; unavailable browser -> exit 4 INCOMPLETE
    await expect(
      runBrowserSuiteV1(repo, buildDefaultSmokeSuiteV1("https://example.invalid/")),
    ).rejects.toThrow(/not loopback/u);
    await expect(
      runBrowserSuiteV1(repo, { version: 1, origin: "ftp://127.0.0.1", journeys: [] }),
    ).rejects.toThrow(/http: or https:/u);
    await expect(
      runBrowserSuiteV1(
        repo,
        { version: 1, origin: "http://127.0.0.1:3000", journeys: [{ id: "badstart", name: "bad", start_path: "https://evil.invalid/x", steps: [{ kind: "screenshot" }] }] },
        { launchBrowser: async () => ({ newContext: async () => { throw new Error("unused"); }, close: async () => undefined } as never) },
      ),
    ).rejects.toThrow(/escapes origin/u);

    const unavailable = await runBrowserSuiteV1(repo, buildDefaultSmokeSuiteV1("https://example.invalid/"), {
      allowRemoteOrigin: true,
      launchBrowser: async () => {
        throw new Error("Executable doesn't exist");
      },
    });
    expect(unavailable).toMatchObject({
      outcome: "INCOMPLETE",
      exit_code: 4,
      reason_code: "BROWSER_ENGINE_UNAVAILABLE",
      origin_policy: "remote_explicitly_allowed",
    });

    // CLI arg parsing & error paths
    expect(
      parseBrowserCliArgsV1(["--config", "valid.json", "--url", "http://127.0.0.1:3000", "--allow-remote-origin", "--record", "--format", "json"]),
    ).toEqual({
      configPath: "valid.json",
      url: "http://127.0.0.1:3000",
      allowRemoteOrigin: true,
      record: true,
      format: "json",
    });
    expect(parseCliArgs(["browser", "--format", "json"]).command).toBe("browser");
    expect(() => parseCliArgs(["browser", "--bogus"])).toThrow();
    expect(usageText()).toContain("ascout browser");
    for (const bad of [
      ["--config"],
      ["--config", "a", "--config", "b"],
      ["--url"],
      ["--url", "http://127.0.0.1:1", "--url", "http://127.0.0.1:2"],
      ["--allow-remote-origin", "--allow-remote-origin"],
      ["--record", "--record"],
      ["--format"],
      ["--format", "xml"],
      ["--format", "json", "--format", "terminal"],
      ["--unknown"],
    ]) {
      expect(() => parseBrowserCliArgsV1(bad), bad.join(" ")).toThrow(BrowserCliUsageError);
    }

    // runBrowserCommandV1 missing config & no --url -> exit 4 INCOMPLETE; missing explicit --config -> exit 2; invalid --url -> exit 2
    const chunks: string[] = [];
    const streams = { writeStdout: (t: string) => chunks.push(t), writeStderr: (t: string) => chunks.push(t) };
    expect(await runBrowserCommandV1(repo, { allowRemoteOrigin: false, record: false, format: "json" }, streams)).toBe(4);
    expect(await runBrowserCommandV1(repo, { allowRemoteOrigin: true, record: false, format: "terminal" }, streams)).toBe(4);
    expect(await runBrowserCommandV1(repo, { configPath: "missing.json", allowRemoteOrigin: false, record: false, format: "terminal" }, streams)).toBe(2);
    expect(await runBrowserCommandV1(repo, { configPath: "bad.json", allowRemoteOrigin: false, record: false, format: "terminal" }, streams)).toBe(2);
    const failLaunch = async () => {
      throw new Error("no browser");
    };
    expect(await runBrowserCommandV1(repo, { configPath: "valid.json", allowRemoteOrigin: false, record: false, format: "json" }, streams, { launchBrowser: failLaunch })).toBe(4);
    expect(await runBrowserCommandV1(repo, { configPath: "valid.json", url: "https://remote.invalid", allowRemoteOrigin: true, record: false, format: "terminal" }, streams, { launchBrowser: failLaunch })).toBe(4);
    expect(await runBrowserCommandV1(repo, { url: "http://127.0.0.1:3000/good", allowRemoteOrigin: false, record: false, format: "terminal" }, streams, { launchBrowser: failLaunch })).toBe(4);
    expect(await runBrowserCommandV1(repo, { url: "not-a-url", allowRemoteOrigin: false, record: false, format: "terminal" }, streams)).toBe(2);
    expect(await runBrowserCommandV1(repo, { url: "https://remote.invalid", allowRemoteOrigin: false, record: false, format: "terminal" }, streams)).toBe(2);
    expect(loadBrowserConfigV1(cfgRepo, "bad\0.json").kind).toBe("error");
    const danglingTarget = join(cfgRepo, "dangling-target");
    mkdirSync(danglingTarget, { recursive: true });
    symlinkSync(danglingTarget, join(cfgRepo, "dangling.json"), process.platform === "win32" ? "junction" : "dir");
    rmSync(danglingTarget, { recursive: true, force: true });
    expect(loadBrowserConfigV1(cfgRepo, "dangling.json").kind).toBe("error");

    expect(() => parseBrowserStepConfigV1({ kind: "click", expected: 123 }, 0)).toThrow(/must be a string/u);
    expect(() => parseBrowserStepConfigV1({ kind: "click", timeout_ms: "5" }, 0)).toThrow(/finite number/u);
    expect(() => parseBrowserStepConfigV1({ kind: "click", timeout_ms: 0 }, 0)).toThrow(/finite number/u);
    expect(() => parseBrowserStepConfigV1({ kind: "click", timeout_ms: Number.POSITIVE_INFINITY }, 0)).toThrow(/finite number/u);
    expect(() => parseBrowserStepConfigV1({ kind: "screenshot", max_diff_ratio: -0.1 }, 0)).toThrow(/finite number/u);
    expect(() => parseBrowserStepConfigV1({ kind: "screenshot", max_diff_ratio: 1.5 }, 0)).toThrow(/finite number/u);
    expect(() => parseBrowserStepConfigV1({ kind: "navigate" }, 0)).toThrow(/requires a non-empty string "target"/u);
    expect(() => parseBrowserStepConfigV1({ kind: "navigate", target: "   " }, 0)).toThrow(/requires a non-empty string "target"/u);
    expect(() => parseBrowserStepConfigV1({ kind: "assert_text", selector: "body" }, 0)).toThrow(/requires a non-empty string "expected"/u);
    expect(() => parseBrowserStepConfigV1({ kind: "assert_text", selector: "body", expected: "" }, 0)).toThrow(/requires a non-empty string "expected"/u);
    expect(() => parseBrowserStepConfigV1({ kind: "assert_url" }, 0)).toThrow(/requires a non-empty string "expected"/u);
    expect(() => parseBrowserStepConfigV1({ kind: "fill" }, 0)).toThrow(/requires string "value"/u);
    expect(() => parseBrowserStepConfigV1({ kind: "press" }, 0)).toThrow(/requires string "value"/u);
    expect(() => parseBrowserStepConfigV1({ kind: "press", value: "   " }, 0)).toThrow(/non-empty key/u);
    expect(parseBrowserStepConfigV1({ kind: "press", value: "Enter" }, 0).value).toBe("Enter");
    expect(parseBrowserStepConfigV1({ kind: "assert_url", expected: "/ok" }, 0).expected).toBe("/ok");
    expect(() =>
      parseBrowserSuiteConfigV1({
        version: 1,
        origin: "http://127.0.0.1:1",
        journeys: [{ id: "j", name: "n", start_path: "/", viewport: { width: Number.NaN, height: 600 }, steps: [{ kind: "screenshot" }] }],
      }),
    ).toThrow(/finite width and height/u);

    await expect(runBrowserSuiteV1(repo, { version: 1, origin: "http://127.0.0.1:1", journeys: [] })).rejects.toThrow(/at least 1 journey/u);
    await expect(
      runBrowserSuiteV1(repo, { version: 1, origin: "http://127.0.0.1:1", journeys: [{ id: "j", name: "n", start_path: "/", steps: [] }] }),
    ).rejects.toThrow(/at least 1 step/u);

    expect(() => collectRecordedBrowserArtifactsV1(repo, ["f".repeat(64)])).toThrow(/Recorded screenshot missing from CAS/u);

    const loadErrChunks: string[] = [];
    expect(
      await runBrowserCommandV1(
        repo,
        { allowRemoteOrigin: false, record: false, format: "terminal" },
        { writeStdout: (t) => loadErrChunks.push(t), writeStderr: (t) => loadErrChunks.push(t) },
        {
          loadJourneyRunner: async () => {
            throw new SyntaxError(`broken dynamic journey-runner at ${repo}/secret`);
          },
        },
      ),
    ).toBe(2);
    expect(loadErrChunks.join("")).not.toContain(repo);
    expect(loadErrChunks.join("")).toContain("<repository>");
    expect(
      await runBrowserCommandV1(
        repo,
        { allowRemoteOrigin: false, record: false, format: "terminal" },
        streams,
        {
          loadJourneyRunner: async () => {
            throw "non-error loader throw";
          },
        },
      ),
    ).toBe(2);
    const actualRunner = await import("../src/browser/journey-runner.js");
    expect(
      await runBrowserCommandV1(
        repo,
        { configPath: "valid.json", allowRemoteOrigin: false, record: true, format: "terminal" },
        streams,
        {
          loadJourneyRunner: async () => ({
            ...actualRunner,
            runBrowserSuiteV1: async () => ({
              schema_version: 1,
              kind: "browser",
              ascout_version: "0.0.0",
              origin: "http://127.0.0.1:3000",
              origin_policy: "loopback_only",
              outcome: "COMPLETE",
              exit_code: 0,
              reason_code: "BROWSER_JOURNEYS_PASSED",
              reason_text: "ok",
              executed_count: 1,
              journeys: [],
              screenshot_digests: ["f".repeat(64)],
            }),
          }),
        },
      ),
    ).toBe(2);

    expect(
      await runBrowserCommandV1(
        repo,
        { configPath: "valid.json", allowRemoteOrigin: false, record: false, format: "terminal" },
        streams,
        {
          launchBrowser: () =>
            launchVerifiedChromiumV1({
              loadPw: async () => {
                throw new SyntaxError("corrupt playwright");
              },
            }),
        },
      ),
    ).toBe(2);
    expect(
      await runBrowserCommandV1(
        repo,
        { configPath: "valid.json", allowRemoteOrigin: false, record: false, format: "terminal" },
        streams,
        {
          launchBrowser: () =>
            launchVerifiedChromiumV1({
              loadPw: async () => await import("playwright"),
              readVersion: () => "9.9.9",
            }),
        },
      ),
    ).toBe(2);
    expect(
      await runBrowserCommandV1(
        repo,
        { configPath: "valid.json", allowRemoteOrigin: false, record: false, format: "terminal" },
        streams,
        { launchBrowser: () => launchVerifiedChromiumV1({ loadPw: async () => null }) },
      ),
    ).toBe(4);
    expect(
      await runBrowserCommandV1(
        repo,
        { configPath: "valid.json", allowRemoteOrigin: false, record: false, format: "terminal" },
        streams,
        {
          launchBrowser: () =>
            launchVerifiedChromiumV1({
              loadPw: async () => await import("playwright"),
              readVersion: () => "1.63.0",
              checkChromium: () => {
                throw new Error("missing binary");
              },
            }),
        },
      ),
    ).toBe(4);

    writeFileSync(
      join(repo, "ascout.browser.json"),
      JSON.stringify({
        version: 1,
        origin: "http://127.0.0.1:9999",
        journeys: [{ id: "j1", name: "Override", start_path: "/", steps: [{ kind: "screenshot" }] }],
      }),
      "utf8",
    );
    expect(await runBrowserCommandV1(repo, { url: "http://127.0.0.1:3000", allowRemoteOrigin: false, record: false, format: "terminal" }, streams, { launchBrowser: failLaunch })).toBe(4);
    writeFileSync(join(repo, "ascout.browser.json"), "{broken", "utf8");
    expect(await runBrowserCommandV1(repo, { allowRemoteOrigin: false, record: false, format: "terminal" }, streams)).toBe(2);

    const startNavFail = await runBrowserSuiteV1(repo, buildDefaultSmokeSuiteV1("http://127.0.0.1:3000/down"), {
      launchBrowser: async () => ({
        newContext: async () => ({
          route: async () => undefined,
          routeWebSocket: async () => undefined,
          newPage: async () => ({
            on: () => undefined,
            goto: async () => {
              throw new Error("net::ERR_CONNECTION_REFUSED");
            },
          }),
          close: async () => undefined,
        }),
        close: async () => undefined,
      } as never),
    });
    expect(startNavFail.exit_code).toBe(1);
    expect(startNavFail.journeys[0]?.steps[0]?.reason_code).toBe("START_NAVIGATION_FAILED");

    const recEmptyGit = makeGitRepo("ascout-rec-noconfig-");
    expect(await runBrowserCommandV1(recEmptyGit, { allowRemoteOrigin: false, record: true, format: "json" }, streams)).toBe(4);
    expect(listEvidenceManifestsV1(recEmptyGit).manifests[0]?.artifacts).toEqual([]);

    const dynBearer = ["Bearer", " ", "A".repeat(28)].join("");
    const dynGhp = ["ghp", "_", "9".repeat(24)].join("");
    expect(sanitizeBrowserTextV1(`err ${dynBearer} at ${repo} in ${homedir()}/x`, repo)).toBe("err [REDACTED] at <repository> in <home>/x");
    expect(sanitizeBrowserUrlV1(`http://u:p@127.0.0.1:3000/cb?token=${dynGhp}#f`)).toBe("http://127.0.0.1:3000/cb");
    expect(sanitizeBrowserUrlV1("ws://127.0.0.1:3000/sock?k=1")).toBe("ws://127.0.0.1:3000/sock");
    expect(sanitizeBrowserUrlV1("ftp://example.invalid/secret")).toBe("ftp://[redacted]");
    expect(sanitizeBrowserUrlV1(`bad-url ${dynGhp}`)).toBe("bad-url [REDACTED]");

    await expect(
      launchVerifiedChromiumV1({
        loadPw: async () => {
          throw new SyntaxError("corrupt");
        },
      }),
    ).rejects.toBeInstanceOf(BrowserOperationalError);

    let readCount = 0;
    const driftRepo = makeGitRepo("ascout-browser-drift-");
    const driftStreams = { writeStdout: vi.fn(), writeStderr: vi.fn() };
    const minimalOkBrowser = async () =>
      ({
        newContext: async () => ({
          route: async () => undefined,
          routeWebSocket: async () => undefined,
          newPage: async () => ({
            on: () => undefined,
            goto: async () => undefined,
            url: () => "http://127.0.0.1:3000/",
            screenshot: async () => Buffer.from([1, 2, 3]),
            evaluate: async () => undefined,
          }),
          close: async () => undefined,
        }),
        close: async () => undefined,
      }) as never;
    const driftCode = await runBrowserCommandV1(
      driftRepo,
      { url: "http://127.0.0.1:3000/", allowRemoteOrigin: false, record: true, format: "json" },
      driftStreams,
      {
        launchBrowser: minimalOkBrowser,
        captureEvidenceSource: () => ({
          head_sha: "a".repeat(40),
          detached: false,
          worktree_tree_digest: "1".repeat(64),
          dirty: false,
        }),
        readSourceState: () => {
          readCount += 1;
          return {
            repository_id: "repo-1",
            head_sha: "a".repeat(40),
            tree_digest: readCount === 1 ? "1".repeat(64) : "2".repeat(64),
          };
        },
      },
    );
    expect(driftCode).toBe(3);
    const driftReport = JSON.parse(String(driftStreams.writeStdout.mock.calls[0]?.[0] ?? "{}"));
    expect(driftReport.outcome).toBe("SOURCE_DRIFT");
    expect(driftReport.source_drifted).toBe(true);
    expect(listEvidenceManifestsV1(driftRepo).manifests[0]?.source.worktree_tree_digest).toBe("1".repeat(64));

    const casErrRepo = makeGitRepo("ascout-cas-err-");
    writeFileSync(join(casErrRepo, ".ascout"), "not-a-directory", "utf8");
    expect(
      await runBrowserCommandV1(
        casErrRepo,
        { url: "http://127.0.0.1:3000/", allowRemoteOrigin: false, record: false, format: "terminal" },
        streams,
        { launchBrowser: minimalOkBrowser },
      ),
    ).toBe(2);
    expect(
      await runBrowserCommandV1(
        casErrRepo,
        { allowRemoteOrigin: false, record: true, format: "terminal" },
        streams,
      ),
    ).toBe(2);
    expect(
      await runBrowserCommandV1(
        join(repo, "nonexistent-root"),
        { allowRemoteOrigin: false, record: false, format: "terminal" },
        streams,
      ),
    ).toBe(2);

    const emptyRepo = makeTempDir("ascout-empty-browser-");
    const prevCwd = process.cwd();
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    process.chdir(emptyRepo);
    try {
      expect(await runCli(["browser"])).toBe(4);
      expect(stderrSpy.mock.calls.flat().map(String).join("")).toContain("NO_BROWSER_CONFIG");
      const outSpy = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      expect(await runCli(["security", "--format", "json"])).toBe(4);
      outSpy.mockRestore();
    } finally {
      process.chdir(prevCwd);
    }
  });

  it("executes live Playwright Chromium journeys against a local 127.0.0.1 app with semantic locators, a11y, off-origin blocking, visual diff, CAS screenshots, and --record", async () => {
    let nextHits = 0;
    const dynBadBearer = ["Bearer", " ", "B".repeat(28)].join("");
    const dynBadQuery = ["ghp", "_", "8".repeat(24)].join("");
    const server = createServer((req, res) => {
      if (req.url === "/good") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html lang="en">
<head><title>Ascout Good App</title></head>
<body>
  <main>
    <h1>Welcome</h1>
    <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="Logo" title="App Logo" />
    <label for="email">Email</label>
    <input id="email" type="text" placeholder="you@example.com" data-testid="email-box" />
    <label for="tier">Tier</label>
    <select id="tier"><option value="free">Free</option><option value="pro">Pro</option></select>
    <button id="go" type="button" onclick="console.log('clicked'); document.getElementById('status').textContent = 'Saved:' + document.getElementById('email').value + ':' + document.getElementById('tier').value">Save Profile</button>
    <p id="status">Idle</p>
    <span id="hidden-btn" style="display:none">Hidden</span>
    <a href="/next">Next Page</a>
  </main>
</body>
</html>`);
        return;
      }
      if (req.url === "/ok-redir") {
        res.writeHead(302, { Location: "/next" });
        res.end();
        return;
      }
      if (req.url === "/slash-redir") {
        res.writeHead(302, { Location: `http://127.0.0.1:${(server.address() as AddressInfo).port}//double-slash` });
        res.end();
        return;
      }
      if (req.url === "//double-slash") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html lang="en"><head><title>DoubleSlash</title></head><body><p id="slash-ok">DoubleSlashOk</p></body></html>`);
        return;
      }
      if (req.url === "/r1") {
        res.writeHead(302, { Location: "/r2" });
        res.end();
        return;
      }
      if (req.url === "/r2") {
        res.writeHead(302, { Location: "https://off-origin.invalid/redir-leak" });
        res.end();
        return;
      }
      if (req.url === "/next") {
        nextHits += 1;
        if (nextHits > 1) {
          res.writeHead(302, { Location: "https://off-origin.invalid/toctou-fail" });
          res.end();
          return;
        }
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html lang="en"><head><title>Next</title></head><body><p id="done">Done</p></body></html>`);
        return;
      }
      if (req.url === "/bad") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
<html>
<head><title></title></head>
<body>
  <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
  <img src="/missing-img.png" alt="missing" />
  <button type="button"></button>
  <button type="button">Dup</button>
  <button type="button">Dup</button>
  <input id="dup" type="text" />
  <input id="dup" type="text" />
  <input type="hidden" name="csrf" value="1" />
  <script>
    console.error("synthetic console failure " + ${JSON.stringify(dynBadBearer)});
    fetch("/missing-404?token=" + ${JSON.stringify(dynBadQuery)}).catch(() => {});
    fetch("https://off-origin.invalid/beacon").catch(() => {});
    fetch("/r1").catch(() => {});
    try { new WebSocket("wss://off-origin.invalid/ws"); } catch {}
    setTimeout(() => { throw new Error("uncaught boom"); }, 10);
  </script>
</body>
</html>`);
        return;
      }
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not Found");
    });

    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const port = (server.address() as AddressInfo).port;
    const origin = `http://127.0.0.1:${port}`;
    const repo = makeGitRepo("ascout-live-browser-");

    try {
      // 1. Live passing journey covering ALL semantic locator bindings, interactions, a11y, CAS screenshot, and --record!
      const passConfig = {
        version: 1,
        origin,
        journeys: [
          {
            id: "profile-save",
            name: "Save profile and navigate",
            start_path: "/good",
            steps: [
              { kind: "assert_visible", locator: [{ strategy: "alt-text", value: "Logo" }] },
              { kind: "assert_visible", locator: [{ strategy: "title", value: "App Logo" }] },
              { kind: "assert_visible", locator: [{ strategy: "placeholder", value: "you@example.com" }] },
              { kind: "assert_visible", locator: [{ strategy: "test-id", value: "email-box" }] },
              { kind: "fill", locator: [{ strategy: "label", value: "Email" }], value: "ada" },
              { kind: "type", locator: [{ strategy: "label", value: "Email" }], value: "@ascout" },
              { kind: "press", locator: [{ strategy: "label", value: "Email" }], value: "Tab" },
              { kind: "select", locator: [{ strategy: "label", value: "Tier" }], value: "pro" },
              { kind: "click", locator: [{ strategy: "role", role: "button", value: "Save Profile" }] },
              { kind: "assert_text", selector: "#status", expected: "Saved:ada@ascout:pro" },
              { kind: "assert_a11y" },
              { kind: "assert_no_console_errors" },
              { kind: "assert_no_network_errors" },
              { kind: "screenshot" },
              { kind: "navigate", target: "/ok-redir" },
              { kind: "assert_url", expected: "/next" },
              { kind: "assert_text", locator: [{ strategy: "text", value: "Done" }], expected: "Done" },
              { kind: "navigate", target: "/slash-redir" },
              { kind: "assert_url", expected: "//double-slash" },
              { kind: "assert_text", selector: "#slash-ok", expected: "DoubleSlashOk" },
            ],
          },
        ],
      };
      writeFileSync(join(repo, "ascout.browser.json"), JSON.stringify(passConfig, null, 2), "utf8");

      const stdoutBuf: string[] = [];
      const stderrBuf: string[] = [];
      const prevCwd = process.cwd();
      process.chdir(repo);
      let exitCode: number;
      try {
        vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
          stdoutBuf.push(String(chunk));
          return true;
        });
        vi.spyOn(console, "error").mockImplementation((msg) => {
          stderrBuf.push(String(msg));
        });
        exitCode = await runCli(["browser", "--record", "--format", "json"]);
      } finally {
        process.chdir(prevCwd);
      }
      expect(exitCode).toBe(0);
      const passReport = JSON.parse(stdoutBuf.join(""));
      expect(passReport.outcome).toBe("COMPLETE");
      expect(nextHits).toBe(1);
      expect(passReport.evidence_id).toBeTruthy();
      expect(passReport.screenshot_digests).toHaveLength(1);

      // Verify screenshot is registered as an evidence artifact, survives verify + prune, and matches itself via baseline_screenshot visual diff!
      const recordedManifest = listEvidenceManifestsV1(repo).manifests[0];
      expect(recordedManifest?.artifacts).toHaveLength(1);
      expect(recordedManifest?.artifacts[0]?.role).toBe("screenshot");
      expect(recordedManifest?.artifacts[0]?.media_type).toBe("image/png");
      expect(verifyEvidenceV1(repo, "all").status).toBe("CONTENT_INTEGRITY_VERIFIED");
      await pruneEvidenceV1(repo, { keepLast: 1, dryRun: false });
      const casObj = getCasObjectV1(repo, passReport.screenshot_digests[0]);
      expect(casObj.ok).toBe(true);
      if (casObj.ok) {
        writeFileSync(join(repo, "baseline.png"), casObj.bytes);
      }

      const symBase = makeTempDir("ascout-sym-base-");
      writeFileSync(join(symBase, "escape.png"), "not-png", "utf8");
      writeFileSync(join(repo, ".gitignore"), "sym-base\n", "utf8");
      symlinkSync(symBase, join(repo, "sym-base"), process.platform === "win32" ? "junction" : "dir");
      mkdirSync(join(repo, "dir-baseline.png"), { recursive: true });

      // 2. Consolidated failing + visual-match + default-smoke journeys in a single Chromium session
      const combinedSuite = {
        version: 1 as const,
        origin,
        journeys: [
          {
            id: "regression-suite",
            name: "Detect all regressions",
            start_path: "/bad",
            steps: [
              { kind: "assert_a11y" as const },
              { kind: "assert_no_console_errors" as const },
              { kind: "assert_no_network_errors" as const },
              { kind: "click" as const, locator: [createLocatorCandidate({ strategy: "role", role: "button", value: "Dup", reason: null })] },
              { kind: "click" as const },
              { kind: "navigate" as const, target: "https://attacker.invalid/phish" },
              { kind: "assert_url" as const, expected: "/never-matched" },
              { kind: "assert_text" as const, selector: "body", expected: "NONEXISTENT_TEXT" },
              { kind: "screenshot" as const, baseline_screenshot: "../escape.png" },
              { kind: "screenshot" as const, baseline_screenshot: "missing.png" },
              { kind: "screenshot" as const, baseline_screenshot: "baseline.png", max_diff_ratio: 0 },
              { kind: "screenshot" as const, baseline_screenshot: "sym-base/escape.png" },
              { kind: "screenshot" as const, baseline_screenshot: "dir-baseline.png" },
              { kind: "assert_url" as const },
              { kind: "assert_text" as const, selector: "body" },
              { kind: "navigate" as const },
              { kind: "press" as const, selector: "body" },
              { kind: "click" as const, selector: "#hidden-btn", timeout_ms: 150 },
              { kind: "assert_text" as const, selector: "body", expected: "" },
              { kind: "press" as const, selector: "body", value: "   " },
            ],
          },
          {
            id: "visual-match",
            name: "Visual match baseline",
            start_path: "/good",
            steps: [
              { kind: "screenshot" as const, baseline_screenshot: "baseline.png" },
              { kind: "click" as const, selector: "#hidden-btn", timeout_ms: 150 },
            ],
          },
          buildDefaultSmokeSuiteV1(`${origin}/good`).journeys[0]!,
        ],
      };
      const combinedReport = await runBrowserSuiteV1(repo, combinedSuite);
      expect(combinedReport.outcome).toBe("FINDINGS");
      expect(combinedReport.exit_code).toBe(1);
      const j = combinedReport.journeys[0]!;
      expect(j.blocked_off_origin_urls.some((u) => u.includes("off-origin.invalid/beacon"))).toBe(true);
      expect(j.blocked_off_origin_urls.some((u) => u.includes("off-origin.invalid/redir-leak"))).toBe(true);
      expect(j.blocked_off_origin_urls.some((u) => u.includes("off-origin.invalid/ws"))).toBe(true);
      expect(j.console_errors.length).toBeGreaterThan(0);
      expect(j.console_errors.join("\n")).not.toContain(dynBadBearer);
      expect(j.console_errors.join("\n")).toContain("[REDACTED]");
      expect(j.failed_network_requests.some((r) => r.status === 404)).toBe(true);
      expect(JSON.stringify(j.failed_network_requests)).not.toContain(dynBadQuery);
      expect(j.steps[0]?.a11y_violations?.length).toBeGreaterThanOrEqual(4);
      expect(j.steps[2]).toMatchObject({ status: "FAIL", reason_code: "HTTP_ERROR_RESPONSES" });
      expect(j.steps[3]?.reason_code).toBe("E_LOCATOR_AMBIGUOUS");
      expect(j.steps[4]?.reason_code).toBe("MISSING_LOCATOR");
      expect(j.steps[5]?.reason_code).toBe("OFF_ORIGIN_NAVIGATION_REFUSED");
      expect(j.steps[8]?.reason_code).toBe("BASELINE_PATH_ESCAPED");
      expect(j.steps[9]?.reason_code).toBe("BASELINE_MISSING_OR_UNSAFE");
      expect(j.steps[10]?.visual_diff?.status).toBe("FAIL");
      expect(j.steps[11]?.reason_code).toBe("BASELINE_PATH_ESCAPED");
      expect(j.steps[13]).toMatchObject({ status: "FAIL", reason_code: "MISSING_EXPECTED_URL" });
      expect(j.steps[14]).toMatchObject({ status: "FAIL", reason_code: "MISSING_EXPECTED_TEXT" });
      expect(j.steps[15]).toMatchObject({ status: "FAIL", reason_code: "MISSING_NAVIGATION_TARGET" });
      expect(j.steps[16]).toMatchObject({ status: "FAIL", reason_code: "MISSING_STEP_VALUE" });
      expect(j.steps[18]).toMatchObject({ status: "FAIL", reason_code: "MISSING_EXPECTED_TEXT" });
      expect(j.steps[19]).toMatchObject({ status: "FAIL", reason_code: "MISSING_STEP_VALUE" });
      expect(renderBrowserReportTerminalV1(combinedReport)).toContain("=== Ascout Browser (FINDINGS) ===");
      expect(renderBrowserReportTerminalV1(passReport)).toContain("evidence recorded:");

      expect(combinedReport.journeys[1]?.steps[0]?.visual_diff?.status).toBe("PASS");
      expect(combinedReport.journeys[1]?.steps[1]?.reason_code).toBe("STEP_EXECUTION_ERROR");
      expect(combinedReport.journeys[2]?.status).toBe("PASS");
      expect(typeof bindCandidateToPlaywrightV1).toBe("function");

      const directSession = await launchPlaywrightSession(
        createSessionIdentity({
          application_origin: origin,
          browser_profile: "chromium-default",
          engine: { channel: "bundled-chromium", name: "chromium", version: "pinned-by-playwright-1.63.0" },
          environment: { arch: process.arch, os: process.platform, runtime: "node", runtime_version: process.versions.node },
          session_id: "p8a-adapter-check",
          source_identity: "tree:" + "0".repeat(40),
        }),
        { headless: true },
      );
      await directSession.dispose();
    } finally {
      server.close();
    }
  }, 240_000);
});
