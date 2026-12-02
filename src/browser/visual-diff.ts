import { crc32, inflateSync } from "node:zlib";

import { sha256HexV1 } from "../evidence/cas-store.js";

const PNG_SIGNATURE = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_PNG_PIXELS = 3840 * 2160;
const MAX_PNG_IDAT_BYTES = 16 * 1024 * 1024;
export const DEFAULT_VISUAL_CHANNEL_TOLERANCE = 8 as const;
export const DEFAULT_VISUAL_MAX_DIFF_RATIO = 0.01 as const;

export interface DecodedPngRgbaV1 {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

export interface VisualDiffResultV1 {
  readonly status: "PASS" | "FAIL";
  readonly reason_code: "VISUAL_MATCH" | "VISUAL_DIFF_EXCEEDED" | "DIMENSION_MISMATCH" | "INVALID_PNG";
  readonly width: number;
  readonly height: number;
  readonly baseline_width: number;
  readonly baseline_height: number;
  readonly total_pixels: number;
  readonly changed_pixels: number;
  readonly diff_ratio: number;
  readonly channel_tolerance: number;
  readonly max_diff_ratio: number;
  readonly baseline_sha256: string;
  readonly actual_sha256: string;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) >>> 0) +
    (bytes[offset + 1]! << 16) +
    (bytes[offset + 2]! << 8) +
    bytes[offset + 3]!
  );
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure, bounded PNG decoder supporting standard 8-bit RGB (colorType 2) and RGBA (colorType 6)
 * non-interlaced PNG images as produced by Playwright screenshots. Enforces pixel-count and
 * inflate output limits to prevent decompression-bomb DoS.
 */
export function decodePngRgbaV1(
  bytes: Uint8Array,
  limits: { readonly maxPixels?: number; readonly maxIdatBytes?: number } = {},
): DecodedPngRgbaV1 {
  const maxPixels = limits.maxPixels ?? MAX_PNG_PIXELS;
  const maxIdatBytes = limits.maxIdatBytes ?? MAX_PNG_IDAT_BYTES;
  if (bytes.byteLength < 33) {
    throw new TypeError("PNG input is too short");
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) {
      throw new TypeError("Invalid PNG signature");
    }
  }

  let width = 0;
  let height = 0;
  let colorType = 0;
  let sawIhdr = false;
  let sawIend = false;
  const idatChunks: Uint8Array[] = [];
  let totalIdatBytes = 0;

  let offset = 8;
  while (offset + 12 <= bytes.byteLength) {
    const length = readUint32BE(bytes, offset);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) {
      throw new TypeError(`Truncated PNG chunk ${type}`);
    }
    const expectedCrc = readUint32BE(bytes, dataEnd);
    const actualCrc = crc32(bytes.subarray(offset + 4, dataEnd)) >>> 0;
    if (expectedCrc !== actualCrc) {
      throw new TypeError(`PNG chunk ${type} CRC32 mismatch`);
    }
    if (!sawIhdr && type !== "IHDR") {
      throw new TypeError("PNG IHDR must be the first chunk");
    }
    if (type === "IHDR") {
      if (sawIhdr) throw new TypeError("Duplicate PNG IHDR chunk");
      if (length !== 13) throw new TypeError("Invalid PNG IHDR length");
      width = readUint32BE(bytes, dataStart);
      height = readUint32BE(bytes, dataStart + 4);
      const bitDepth = bytes[dataStart + 8]!;
      colorType = bytes[dataStart + 9]!;
      const compression = bytes[dataStart + 10]!;
      const filter = bytes[dataStart + 11]!;
      const interlace = bytes[dataStart + 12]!;
      if (
        width <= 0 ||
        height <= 0 ||
        width * height > maxPixels ||
        bitDepth !== 8 ||
        (colorType !== 2 && colorType !== 6) ||
        compression !== 0 ||
        filter !== 0 ||
        interlace !== 0
      ) {
        throw new TypeError("Unsupported or oversized PNG IHDR format");
      }
      sawIhdr = true;
    } else if (type === "IDAT") {
      totalIdatBytes += length;
      if (totalIdatBytes > maxIdatBytes) {
        throw new TypeError("PNG IDAT exceeds byte limit");
      }
      idatChunks.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }

  if (!sawIhdr || !sawIend || idatChunks.length === 0) {
    throw new TypeError("Incomplete PNG chunk stream");
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const expectedInflated = height * (1 + stride);
  const inflated = inflateSync(Buffer.concat(idatChunks), { maxOutputLength: expectedInflated });
  if (inflated.byteLength !== expectedInflated) {
    throw new TypeError("Decoded PNG scanline length mismatch");
  }

  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filterType = inflated[y * (1 + stride)]!;
    const srcRow = y * (1 + stride) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = inflated[srcRow + x]!;
      const left = x >= bpp ? raw[dstRow + x - bpp]! : 0;
      const up = y > 0 ? raw[dstRow - stride + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? raw[dstRow - stride + x - bpp]! : 0;
      let recon: number;
      if (filterType === 0) recon = value;
      else if (filterType === 1) recon = value + left;
      else if (filterType === 2) recon = value + up;
      else if (filterType === 3) recon = value + ((left + up) >> 1);
      else if (filterType === 4) recon = value + paethPredictor(left, up, upLeft);
      else throw new TypeError(`Unsupported PNG filter type ${filterType}`);
      raw[dstRow + x] = recon & 0xff;
    }
  }

  if (bpp === 4) {
    return { width, height, rgba: raw };
  }
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
    rgba[j] = raw[i]!;
    rgba[j + 1] = raw[i + 1]!;
    rgba[j + 2] = raw[i + 2]!;
    rgba[j + 3] = 255;
  }
  return { width, height, rgba };
}

/**
 * Deterministic pixel-by-pixel RGBA visual diff between two PNG screenshots.
 */
export function comparePngScreenshotsV1(
  baselineBytes: Uint8Array,
  actualBytes: Uint8Array,
  options: { readonly channelTolerance?: number; readonly maxDiffRatio?: number } = {},
): VisualDiffResultV1 {
  const channelTolerance = options.channelTolerance ?? DEFAULT_VISUAL_CHANNEL_TOLERANCE;
  const maxDiffRatio = options.maxDiffRatio ?? DEFAULT_VISUAL_MAX_DIFF_RATIO;
  const baselineSha = sha256HexV1(baselineBytes);
  const actualSha = sha256HexV1(actualBytes);

  let baseline: DecodedPngRgbaV1;
  let actual: DecodedPngRgbaV1;
  try {
    baseline = decodePngRgbaV1(baselineBytes);
    actual = decodePngRgbaV1(actualBytes);
  } catch {
    return {
      status: "FAIL",
      reason_code: "INVALID_PNG",
      width: 0,
      height: 0,
      baseline_width: 0,
      baseline_height: 0,
      total_pixels: 0,
      changed_pixels: 0,
      diff_ratio: 1,
      channel_tolerance: channelTolerance,
      max_diff_ratio: maxDiffRatio,
      baseline_sha256: baselineSha,
      actual_sha256: actualSha,
    };
  }

  if (baseline.width !== actual.width || baseline.height !== actual.height) {
    return {
      status: "FAIL",
      reason_code: "DIMENSION_MISMATCH",
      width: actual.width,
      height: actual.height,
      baseline_width: baseline.width,
      baseline_height: baseline.height,
      total_pixels: actual.width * actual.height,
      changed_pixels: actual.width * actual.height,
      diff_ratio: 1,
      channel_tolerance: channelTolerance,
      max_diff_ratio: maxDiffRatio,
      baseline_sha256: baselineSha,
      actual_sha256: actualSha,
    };
  }

  const totalPixels = actual.width * actual.height;
  let changedPixels = 0;
  for (let i = 0; i < totalPixels * 4; i += 4) {
    const dr = Math.abs(baseline.rgba[i]! - actual.rgba[i]!);
    const dg = Math.abs(baseline.rgba[i + 1]! - actual.rgba[i + 1]!);
    const db = Math.abs(baseline.rgba[i + 2]! - actual.rgba[i + 2]!);
    const da = Math.abs(baseline.rgba[i + 3]! - actual.rgba[i + 3]!);
    if (dr > channelTolerance || dg > channelTolerance || db > channelTolerance || da > channelTolerance) {
      changedPixels += 1;
    }
  }
  const diffRatio = changedPixels / totalPixels;
  const passed = diffRatio <= maxDiffRatio;
  return {
    status: passed ? "PASS" : "FAIL",
    reason_code: passed ? "VISUAL_MATCH" : "VISUAL_DIFF_EXCEEDED",
    width: actual.width,
    height: actual.height,
    baseline_width: baseline.width,
    baseline_height: baseline.height,
    total_pixels: totalPixels,
    changed_pixels: changedPixels,
    diff_ratio: changedPixels === 0 ? 0 : Math.max(0.000001, Number(diffRatio.toFixed(6))),
    channel_tolerance: channelTolerance,
    max_diff_ratio: maxDiffRatio,
    baseline_sha256: baselineSha,
    actual_sha256: actualSha,
  };
}
