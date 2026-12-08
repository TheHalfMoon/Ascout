import { lstatSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { readBoundedRegularFileV1 } from "../../evidence/cas-store.js";

export type LockEcosystemV1 = "npm" | "cargo" | "pypi" | "go" | "maven";

export interface LockfilePackageV1 {
  readonly ecosystem: LockEcosystemV1;
  readonly name: string;
  readonly version: string;
  readonly purl: string;
  readonly resolved_url: string | null;
  readonly integrity: string | null;
  readonly path: string;
  readonly line: number;
}

export interface OfflineOsvAdvisoryV1 {
  readonly id: string;
  readonly ecosystem: LockEcosystemV1;
  readonly package: string;
  readonly introduced: string;
  readonly fixed: string;
  readonly severity: "critical" | "high" | "medium";
  readonly summary: string;
}

export interface OfflineOsvMatchV1 {
  readonly package: LockfilePackageV1;
  readonly advisory: OfflineOsvAdvisoryV1;
}

export interface CycloneDxComponentV1 {
  readonly type: "library";
  readonly name: string;
  readonly version: string;
  readonly purl: string;
  readonly hashes?: readonly { readonly alg: string; readonly content: string }[];
}

export interface CycloneDxSbomV1 {
  readonly bomFormat: "CycloneDX";
  readonly specVersion: "1.5";
  readonly version: 1;
  readonly metadata: Readonly<{
    readonly timestamp: string;
    readonly component: Readonly<{ readonly type: "application"; readonly name: string; readonly version: string }>;
  }>;
  readonly components: readonly CycloneDxComponentV1[];
}

export interface SpdxLicenseFindingV1 {
  readonly package: string;
  readonly version: string;
  readonly license: string;
  readonly classification: "permissive" | "copyleft" | "unknown";
}

export interface SpdxLicenseAuditV1 {
  readonly scanned_packages: number;
  readonly permissive: readonly SpdxLicenseFindingV1[];
  readonly copyleft: readonly SpdxLicenseFindingV1[];
  readonly unknown: readonly SpdxLicenseFindingV1[];
}

export const BUILTIN_OFFLINE_OSV_ADVISORIES_V1: readonly OfflineOsvAdvisoryV1[] = [
  {
    id: "GHSA-mh6f-8j2x-4483",
    ecosystem: "npm",
    package: "event-stream",
    introduced: "3.3.6",
    fixed: "4.0.0",
    severity: "critical",
    summary: "Malicious flatmap-stream supply-chain compromise.",
  },
  {
    id: "GHSA-pjwm-rvh2-c87w",
    ecosystem: "npm",
    package: "ua-parser-js",
    introduced: "0.7.29",
    fixed: "0.7.30",
    severity: "critical",
    summary: "Compromised ua-parser-js release containing credential malware.",
  },
  {
    id: "GHSA-97m3-w2cp-4xx6",
    ecosystem: "npm",
    package: "node-ipc",
    introduced: "10.1.1",
    fixed: "10.1.3",
    severity: "critical",
    summary: "Sabotaged node-ipc release with destructive file wiper.",
  },
  {
    id: "GHSA-35jh-r3h4-6jhm",
    ecosystem: "npm",
    package: "lodash",
    introduced: "4.17.0",
    fixed: "4.17.21",
    severity: "high",
    summary: "Command injection fixed in lodash >= 4.17.21.",
  },
  {
    id: "GHSA-xvch-5gv4-984h",
    ecosystem: "npm",
    package: "minimist",
    introduced: "1.2.0",
    fixed: "1.2.6",
    severity: "high",
    summary: "Prototype pollution fixed in minimist >= 1.2.6.",
  },
  {
    id: "RUSTSEC-2020-0071",
    ecosystem: "cargo",
    package: "time",
    introduced: "0.2.0",
    fixed: "0.2.23",
    severity: "high",
    summary: "Potential segfault in time < 0.2.23.",
  },
  {
    id: "PYSEC-2022-42992",
    ecosystem: "pypi",
    package: "pyyaml",
    introduced: "5.1",
    fixed: "5.4",
    severity: "critical",
    summary: "Arbitrary code execution in PyYAML < 5.4 full_load.",
  },
];

const COPYLEFT_RE = /\b(?:AGPL|GPL|LGPL|SSPL|EUPL|OSL|CPL|EPL-1\.0)\b/iu;

function encodePurl(ecosystem: LockEcosystemV1, name: string, version: string): string {
  let normalizedName = name;
  if (name.startsWith("@")) {
    normalizedName = `%40${name.slice(1).replace("/", "%2F")}`;
  } else if (ecosystem === "pypi") {
    normalizedName = name.toLowerCase();
  }
  return `pkg:${ecosystem}/${normalizedName}@${version}`;
}

/** Compares dotted numeric version strings (strips pre-release suffixes consistently). */
export function compareSemverV1(left: string, right: string): number {
  const parse = (v: string): readonly [number, number, number, string] => {
    const clean = v.trim().replace(/^v/iu, "");
    const dash = clean.indexOf("-");
    const core = dash === -1 ? clean : clean.slice(0, dash);
    const pre = dash === -1 ? "" : clean.slice(dash + 1);
    const parts = core.split(".").map((n) => (/^\d+$/u.test(n) ? Number(n) : 0));
    return [parts[0]!, parts[1] ?? 0, parts[2] ?? 0, pre];
  };
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return (a[i] as number) < (b[i] as number) ? -1 : 1;
  }
  if (a[3] === b[3]) return 0;
  if (a[3] === "") return 1;
  if (b[3] === "") return -1;
  return a[3] < b[3] ? -1 : 1;
}

/** Returns true when `version` lies in half-open interval `[introduced, fixed)`. */
export function matchesOsvRangeV1(version: string, introduced: string, fixed: string): boolean {
  return compareSemverV1(version, introduced) >= 0 && compareSemverV1(version, fixed) < 0;
}

/** Parses npm package-lock.json `packages` map into normalized PURL entries. */
export function parsePackageLockPurlsV1(relPath: string, content: string): readonly LockfilePackageV1[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const packages = (parsed as Record<string, unknown>).packages;
  if (typeof packages !== "object" || packages === null) return [];
  const out: LockfilePackageV1[] = [];
  for (const [pkgKey, rawEntry] of Object.entries(packages as Record<string, unknown>)) {
    if (pkgKey === "" || typeof rawEntry !== "object" || rawEntry === null) continue;
    const entry = rawEntry as Record<string, unknown>;
    if (entry.link === true || typeof entry.version !== "string") continue;
    const name = pkgKey.replace(/^.*node_modules\//u, "");
    out.push({
      ecosystem: "npm",
      name,
      version: entry.version,
      purl: encodePurl("npm", name, entry.version),
      resolved_url: typeof entry.resolved === "string" ? entry.resolved : null,
      integrity: typeof entry.integrity === "string" ? entry.integrity : null,
      path: relPath,
      line: 1,
    });
  }
  return out;
}

/** Parses pnpm-lock.yaml package keys and tarball/integrity attributes into normalized PURL entries. */
export function parsePnpmLockPurlsV1(relPath: string, content: string): readonly LockfilePackageV1[] {
  const lines = content.split("\n");
  const out: LockfilePackageV1[] = [];
  let inPackages = false;
  let current: { name: string; version: string; resolved_url: string | null; integrity: string | null; line: number } | null = null;

  const flush = (): void => {
    if (current === null) return;
    out.push({
      ecosystem: "npm",
      name: current.name,
      version: current.version,
      purl: encodePurl("npm", current.name, current.version),
      resolved_url: current.resolved_url,
      integrity: current.integrity,
      path: relPath,
      line: current.line,
    });
    current = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    if (/^packages:\s*$/u.test(raw)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    if (/^\S/u.test(raw)) break;
    const pkgMatch = /^  '?\/?(@?[^@':\s]+(?:@[^/':\s]+)?)@(\d[^(':\s]+)(?:\([^']*\))?'?:\s*$/u.exec(raw);
    if (pkgMatch !== null) {
      flush();
      const full = pkgMatch[1]!.replace(/^\/+/u, "");
      current = { name: full, version: pkgMatch[2]!, resolved_url: null, integrity: null, line: i + 1 };
      continue;
    }
    if (current === null) continue;
    const tarball = /\btarball:\s*["']?([^"'\s,}]+)["']?/u.exec(raw);
    if (tarball !== null) current.resolved_url = tarball[1]!;
    const integrity = /\bintegrity:\s*["']?([^"'\s,}]+)["']?/u.exec(raw);
    if (integrity !== null) current.integrity = integrity[1]!;
  }
  flush();
  return out;
}

/** Parses yarn.lock v1 blocks into normalized PURL entries. */
export function parseYarnLockPurlsV1(relPath: string, content: string): readonly LockfilePackageV1[] {
  const lines = content.split("\n");
  const out: LockfilePackageV1[] = [];
  let name: string | null = null;
  let version: string | null = null;
  let resolvedUrl: string | null = null;
  let integrity: string | null = null;
  let headerLine = 1;

  const flush = (): void => {
    if (name !== null && version !== null) {
      out.push({
        ecosystem: "npm",
        name,
        version,
        purl: encodePurl("npm", name, version),
        resolved_url: resolvedUrl,
        integrity,
        path: relPath,
        line: headerLine,
      });
    }
    name = null;
    version = null;
    resolvedUrl = null;
    integrity = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    if (raw.trim() === "") {
      flush();
      continue;
    }
    if (raw.startsWith("#")) continue;
    if (!raw.startsWith(" ") && raw.trimEnd().endsWith(":")) {
      flush();
      const firstSpec = raw.split(",")[0]!.trim().replace(/^["']|["':]+$/gu, "");
      const atIdx = firstSpec.lastIndexOf("@");
      if (atIdx > 0) {
        name = firstSpec.slice(0, atIdx);
        headerLine = i + 1;
      }
      continue;
    }
    const verMatch = /^\s+version\s+["']?([^"'\s]+)["']?/u.exec(raw);
    if (verMatch !== null) version = verMatch[1]!;
    const resMatch = /^\s+resolved\s+["']?([^"'\s#]+)["']?/u.exec(raw);
    if (resMatch !== null) resolvedUrl = resMatch[1]!;
    const intMatch = /^\s+integrity\s+["']?([^"'\s]+)["']?/u.exec(raw);
    if (intMatch !== null) integrity = intMatch[1]!;
  }
  flush();
  return out;
}

/** Parses Cargo.lock `[[package]]` entries into normalized PURL entries. */
export function parseCargoLockPurlsV1(relPath: string, content: string): readonly LockfilePackageV1[] {
  const lines = content.split("\n");
  const out: LockfilePackageV1[] = [];
  let active: { name: string | null; version: string | null; source: string | null; checksum: string | null; line: number } | null = null;

  const flush = (): void => {
    if (active !== null && active.name !== null && active.version !== null) {
      out.push({
        ecosystem: "cargo",
        name: active.name,
        version: active.version,
        purl: encodePurl("cargo", active.name, active.version),
        resolved_url: active.source,
        integrity: active.checksum,
        path: relPath,
        line: active.line,
      });
    }
    active = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "[[package]]") {
      flush();
      active = { name: null, version: null, source: null, checksum: null, line: i + 1 };
      continue;
    }
    if (active === null) continue;
    const kv = /^(name|version|source|checksum)\s*=\s*"([^"]*)"/u.exec(trimmed);
    if (kv === null) continue;
    if (kv[1] === "name") active.name = kv[2]!;
    else if (kv[1] === "version") active.version = kv[2]!;
    else if (kv[1] === "source") active.source = kv[2]!;
    else active.checksum = kv[2]!;
  }
  flush();
  return out;
}

/** Parses pinned `name==version` Python requirement lines into normalized PURL entries. */
export function parseRequirementsPurlsV1(relPath: string, content: string): readonly LockfilePackageV1[] {
  const lines = content.split("\n");
  const out: LockfilePackageV1[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const clean = lines[i]!.split("#")[0]!.trim();
    const m = /^([A-Za-z0-9._-]+)==([A-Za-z0-9.+_-]+)/u.exec(clean);
    if (m === null) continue;
    out.push({
      ecosystem: "pypi",
      name: m[1]!,
      version: m[2]!,
      purl: encodePurl("pypi", m[1]!, m[2]!),
      resolved_url: null,
      integrity: null,
      path: relPath,
      line: i + 1,
    });
  }
  return out;
}

/** Matches parsed lockfile packages against built-in + optional caller OSV advisories offline. */
export function matchOfflineOsvAdvisoriesV1(
  packages: readonly LockfilePackageV1[],
  extraAdvisories: readonly OfflineOsvAdvisoryV1[] = [],
): readonly OfflineOsvMatchV1[] {
  const catalog = [...BUILTIN_OFFLINE_OSV_ADVISORIES_V1, ...extraAdvisories];
  const matches: OfflineOsvMatchV1[] = [];
  for (const pkg of packages) {
    for (const adv of catalog) {
      if (
        adv.ecosystem === pkg.ecosystem &&
        adv.package.toLowerCase() === pkg.name.toLowerCase() &&
        matchesOsvRangeV1(pkg.version, adv.introduced, adv.fixed)
      ) {
        matches.push({ package: pkg, advisory: adv });
      }
    }
  }
  return matches;
}

/** Parses `poetry.lock` or `uv.lock` TOML `[[package]]` entries into normalized PyPI PURL entries. */
export function parsePoetryOrUvLockPurlsV1(relPath: string, content: string): readonly LockfilePackageV1[] {
  const lines = content.split("\n");
  const out: LockfilePackageV1[] = [];
  let active: { name: string | null; version: string | null; line: number } | null = null;

  const flush = (): void => {
    if (active !== null && active.name !== null && active.version !== null) {
      out.push({
        ecosystem: "pypi",
        name: active.name,
        version: active.version,
        purl: encodePurl("pypi", active.name, active.version),
        resolved_url: null,
        integrity: null,
        path: relPath,
        line: active.line,
      });
    }
    active = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed === "[[package]]") {
      flush();
      active = { name: null, version: null, line: i + 1 };
      continue;
    }
    if (trimmed.startsWith("[")) {
      flush();
      continue;
    }
    if (active === null) continue;
    const kv = /^(name|version)\s*=\s*"([^"]+)"/u.exec(trimmed);
    if (kv === null) continue;
    if (kv[1] === "name") active.name = kv[2]!;
    else active.version = kv[2]!;
  }
  flush();
  return out;
}

/** Parses Go `go.sum` and `go.mod` module requirements into normalized Go PURL entries. */
export function parseGoSumOrModPurlsV1(relPath: string, content: string): readonly LockfilePackageV1[] {
  const isSum = basename(relPath).toLowerCase() === "go.sum";
  const lines = content.split("\n");
  const byKey = new Map<string, { readonly pkg: LockfilePackageV1; readonly hasArchiveHash: boolean }>();

  if (isSum) {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^([^\s]+)\s+v([^\s/]+)(\/go\.mod)?\s+([^\s]+)\s*$/u.exec(lines[i]!.trim());
      if (m === null) continue;
      const name = m[1]!;
      const version = m[2]!;
      const hasArchiveHash = m[3] === undefined;
      const key = `${name}@${version}`;
      const existing = byKey.get(key);
      if (existing !== undefined && existing.hasArchiveHash) continue;
      byKey.set(key, {
        hasArchiveHash,
        pkg: {
          ecosystem: "go",
          name,
          version,
          purl: encodePurl("go", name, version),
          resolved_url: null,
          integrity: m[4]!,
          path: relPath,
          line: i + 1,
        },
      });
    }
    return [...byKey.values()].map((item) => item.pkg);
  }

  let inRequire = false;
  const out: LockfilePackageV1[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const clean = lines[i]!.split("//")[0]!.trim();
    if (clean.length === 0) continue;
    if (/^require\s*\($/u.test(clean)) {
      inRequire = true;
      continue;
    }
    if (inRequire && clean === ")") {
      inRequire = false;
      continue;
    }
    const spec = inRequire ? clean : (/^require\s+(.+)$/u.exec(clean)?.[1] ?? "");
    const mod = /^([^\s]+)\s+v([^\s]+)$/u.exec(spec.trim());
    if (mod !== null) {
      out.push({
        ecosystem: "go",
        name: mod[1]!,
        version: mod[2]!,
        purl: encodePurl("go", mod[1]!, mod[2]!),
        resolved_url: null,
        integrity: null,
        path: relPath,
        line: i + 1,
      });
    }
  }
  return out;
}

/** Parses Maven `pom.xml` `<dependency>` declarations with concrete versions into Maven PURL entries. */
export function parseMavenPomPurlsV1(relPath: string, content: string): readonly LockfilePackageV1[] {
  const out: LockfilePackageV1[] = [];
  for (const depMatch of content.matchAll(/<dependency>([\s\S]*?)<\/dependency>/gu)) {
    const block = depMatch[1]!;
    const groupId = /<groupId>\s*([^<\s]+)\s*<\/groupId>/u.exec(block)?.[1];
    const artifactId = /<artifactId>\s*([^<\s]+)\s*<\/artifactId>/u.exec(block)?.[1];
    const version = /<version>\s*([^<\s]+)\s*<\/version>/u.exec(block)?.[1];
    if (groupId === undefined || artifactId === undefined || version === undefined || version.includes("${")) {
      continue;
    }
    const line = content.slice(0, depMatch.index).split("\n").length;
    const name = `${groupId}:${artifactId}`;
    out.push({
      ecosystem: "maven",
      name,
      version,
      purl: `pkg:maven/${groupId}/${artifactId}@${version}`,
      resolved_url: null,
      integrity: null,
      path: relPath,
      line,
    });
  }
  return out;
}

/** Collects normalized PURL entries from any supported repository lockfiles. */
export function collectLockfilePackagesForFileV1(relPath: string, content: string): readonly LockfilePackageV1[] {
  const base = basename(relPath).toLowerCase();
  if (base === "package-lock.json") return parsePackageLockPurlsV1(relPath, content);
  if (base === "pnpm-lock.yaml") return parsePnpmLockPurlsV1(relPath, content);
  if (base === "yarn.lock") return parseYarnLockPurlsV1(relPath, content);
  if (base === "cargo.lock") return parseCargoLockPurlsV1(relPath, content);
  if (base === "poetry.lock" || base === "uv.lock") return parsePoetryOrUvLockPurlsV1(relPath, content);
  if (base === "go.sum" || base === "go.mod") return parseGoSumOrModPurlsV1(relPath, content);
  if (base === "pom.xml") return parseMavenPomPurlsV1(relPath, content);
  if (base === "requirements.txt" || /^requirements-[a-z0-9_.-]+\.txt$/u.test(base)) {
    return parseRequirementsPurlsV1(relPath, content);
  }
  return [];
}

function readContainedLockJsonOrTextV1(absPath: string, maxBytes = 16 * 1024 * 1024): string | null {
  const read = readBoundedRegularFileV1(absPath, maxBytes);
  return read.kind === "ok" ? read.bytes.toString("utf8") : null;
}

/** Generates a native CycloneDX 1.5 JSON SBOM directly from repository lockfiles without external tools. */
export function generateCycloneDxSbomV1(
  repoRoot: string,
  options: { readonly timestamp?: string } = {},
): CycloneDxSbomV1 {
  let appName = basename(repoRoot);
  let appVersion = "0.0.0";
  const pkgRaw = readContainedLockJsonOrTextV1(join(repoRoot, "package.json"), 1024 * 1024);
  if (pkgRaw !== null) {
    try {
      const parsed = JSON.parse(pkgRaw) as { name?: unknown; version?: unknown };
      if (typeof parsed.name === "string" && parsed.name.length > 0) appName = parsed.name;
      if (typeof parsed.version === "string" && parsed.version.length > 0) appVersion = parsed.version;
    } catch {
      // Keep fallback metadata when root package.json cannot be parsed.
    }
  }

  const seen = new Set<string>();
  const components: CycloneDxComponentV1[] = [];
  for (const name of [
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "Cargo.lock",
    "poetry.lock",
    "uv.lock",
    "requirements.txt",
    "go.sum",
    "go.mod",
    "pom.xml",
  ]) {
    const rawLock = readContainedLockJsonOrTextV1(join(repoRoot, name));
    if (rawLock === null) continue;
    for (const pkg of collectLockfilePackagesForFileV1(name, rawLock)) {
      if (seen.has(pkg.purl)) continue;
      seen.add(pkg.purl);
      const component: CycloneDxComponentV1 = {
        type: "library",
        name: pkg.name,
        version: pkg.version,
        purl: pkg.purl,
      };
      if (pkg.integrity !== null && pkg.integrity.startsWith("sha512-")) {
        const hex = Buffer.from(pkg.integrity.slice(7), "base64").toString("hex");
        components.push({ ...component, hashes: [{ alg: "SHA-512", content: hex }] });
      } else if (pkg.integrity !== null && /^[0-9a-f]{64}$/iu.test(pkg.integrity)) {
        components.push({ ...component, hashes: [{ alg: "SHA-256", content: pkg.integrity.toLowerCase() }] });
      } else {
        components.push(component);
      }
    }
  }

  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      timestamp: options.timestamp ?? new Date().toISOString(),
      component: { type: "application", name: appName, version: appVersion },
    },
    components,
  };
}

/** Audits installed node_modules package licenses offline cleanly without following symlinks. */
export function auditLocalSpdxLicensesV1(repoRoot: string): SpdxLicenseAuditV1 {
  const nm = join(repoRoot, "node_modules");
  const permissive: SpdxLicenseFindingV1[] = [];
  const copyleft: SpdxLicenseFindingV1[] = [];
  const unknown: SpdxLicenseFindingV1[] = [];
  const nmStat = lstatSync(nm, { bigint: true, throwIfNoEntry: false });
  if (nmStat === undefined || nmStat.isSymbolicLink() || !nmStat.isDirectory()) {
    return { scanned_packages: 0, permissive, copyleft, unknown };
  }

  const pkgDirs: string[] = [];
  for (const entry of readdirSync(nm).sort()) {
    if (entry.startsWith(".")) continue;
    const full = join(nm, entry);
    const entryStat = lstatSync(full, { bigint: true, throwIfNoEntry: false });
    if (entryStat === undefined || entryStat.isSymbolicLink() || !entryStat.isDirectory()) continue;
    if (entry.startsWith("@")) {
      for (const scoped of readdirSync(full).sort()) {
        const scopedFull = join(full, scoped);
        const scopedStat = lstatSync(scopedFull, { bigint: true, throwIfNoEntry: false });
        if (scopedStat !== undefined && !scopedStat.isSymbolicLink() && scopedStat.isDirectory()) {
          pkgDirs.push(scopedFull);
        }
      }
    } else {
      pkgDirs.push(full);
    }
  }

  for (const dir of pkgDirs) {
    const pkgRaw = readContainedLockJsonOrTextV1(join(dir, "package.json"), 1024 * 1024);
    if (pkgRaw === null) continue;
    try {
      const parsed = JSON.parse(pkgRaw) as { name?: unknown; version?: unknown; license?: unknown };
      const name = typeof parsed.name === "string" ? parsed.name : basename(dir);
      const version = typeof parsed.version === "string" ? parsed.version : "0.0.0";
      const license = typeof parsed.license === "string" ? parsed.license : "UNKNOWN";
      if (license === "UNKNOWN" || license.trim() === "") {
        unknown.push({ package: name, version, license: "UNKNOWN", classification: "unknown" });
      } else if (COPYLEFT_RE.test(license)) {
        copyleft.push({ package: name, version, license, classification: "copyleft" });
      } else {
        permissive.push({ package: name, version, license, classification: "permissive" });
      }
    } catch {
      unknown.push({ package: basename(dir), version: "0.0.0", license: "UNREADABLE", classification: "unknown" });
    }
  }

  return {
    scanned_packages: permissive.length + copyleft.length + unknown.length,
    permissive,
    copyleft,
    unknown,
  };
}

export interface LocalOsvLoadResultV1 {
  readonly advisories: readonly OfflineOsvAdvisoryV1[];
  readonly files_loaded: number;
  readonly skipped_files: number;
  readonly errors: readonly string[];
}

const OSV_ECOSYSTEM_MAP: Readonly<Record<string, LockEcosystemV1>> = {
  npm: "npm",
  "crates.io": "cargo",
  cargo: "cargo",
  pypi: "pypi",
  go: "go",
  golang: "go",
  maven: "maven",
};

function normalizeOsvSeverityV1(rawSeverity: unknown): OfflineOsvAdvisoryV1["severity"] {
  if (typeof rawSeverity === "string") {
    const upper = rawSeverity.toUpperCase();
    if (upper === "CRITICAL") return "critical";
    if (upper === "HIGH") return "high";
  }
  return "medium";
}

function mapOsvJsonToAdvisoriesV1(raw: unknown): OfflineOsvAdvisoryV1[] {
  if (typeof raw !== "object" || raw === null) return [];
  const obj = raw as {
    readonly id?: unknown;
    readonly summary?: unknown;
    readonly details?: unknown;
    readonly database_specific?: { readonly severity?: unknown };
    readonly affected?: unknown;
  };
  if (typeof obj.id !== "string" || !Array.isArray(obj.affected)) return [];
  const severity = normalizeOsvSeverityV1(obj.database_specific?.severity);
  let summary = `Offline OSV advisory ${obj.id}`;
  if (typeof obj.summary === "string") summary = obj.summary;
  else if (typeof obj.details === "string") summary = obj.details.slice(0, 160);
  const out: OfflineOsvAdvisoryV1[] = [];

  for (const affRaw of obj.affected) {
    if (typeof affRaw !== "object" || affRaw === null) continue;
    const aff = affRaw as {
      readonly package?: { readonly ecosystem?: unknown; readonly name?: unknown };
      readonly ranges?: unknown;
      readonly database_specific?: { readonly severity?: unknown };
    };
    const ecoRaw = typeof aff.package?.ecosystem === "string" ? aff.package.ecosystem.toLowerCase() : "";
    const eco = OSV_ECOSYSTEM_MAP[ecoRaw];
    if (eco === undefined || typeof aff.package?.name !== "string" || !Array.isArray(aff.ranges)) continue;
    const effSeverity =
      aff.database_specific?.severity !== undefined ? normalizeOsvSeverityV1(aff.database_specific.severity) : severity;

    for (const rangeRaw of aff.ranges) {
      if (typeof rangeRaw !== "object" || rangeRaw === null || !Array.isArray((rangeRaw as { events?: unknown }).events)) {
        continue;
      }
      let introduced: string | null = "0.0.0";
      for (const evRaw of (rangeRaw as { readonly events: readonly unknown[] }).events) {
        if (typeof evRaw !== "object" || evRaw === null) continue;
        const ev = evRaw as { readonly introduced?: unknown; readonly fixed?: unknown };
        if (typeof ev.introduced === "string") introduced = ev.introduced;
        if (typeof ev.fixed === "string" && introduced !== null) {
          out.push({
            id: obj.id,
            ecosystem: eco,
            package: aff.package.name,
            introduced,
            fixed: ev.fixed,
            severity: effSeverity,
            summary,
          });
          introduced = null;
        }
      }
    }
  }
  return out;
}

/**
 * Loads local offline OSV JSON files (a single file or directory of `.json` advisories) with
 * symlink refusal and bounded file reads for air-gapped `--osv-db` vulnerability matching.
 */
export function loadLocalOsvDatabaseV1(
  dbPath: string,
  options: { readonly maxFiles?: number; readonly maxFileBytes?: number } = {},
): LocalOsvLoadResultV1 {
  const maxFiles = options.maxFiles ?? 500;
  const maxFileBytes = options.maxFileBytes ?? 4 * 1024 * 1024;
  const rootStat = lstatSync(dbPath, { bigint: true, throwIfNoEntry: false });
  if (rootStat === undefined || rootStat.isSymbolicLink()) {
    return { advisories: [], files_loaded: 0, skipped_files: 0, errors: ["OSV database path does not exist or is a symlink."] };
  }

  const candidateFiles: string[] = [];
  let skippedFiles = 0;
  if (rootStat.isDirectory()) {
    for (const entry of readdirSync(dbPath).sort()) {
      const full = join(dbPath, entry);
      const st = lstatSync(full, { bigint: true, throwIfNoEntry: false });
      if (st === undefined || st.isSymbolicLink() || !st.isFile() || !entry.toLowerCase().endsWith(".json")) {
        skippedFiles += 1;
        continue;
      }
      if (candidateFiles.length >= maxFiles) {
        skippedFiles += 1;
        continue;
      }
      candidateFiles.push(full);
    }
  } else {
    candidateFiles.push(dbPath);
  }

  const advisories: OfflineOsvAdvisoryV1[] = [];
  const errors: string[] = [];
  let filesLoaded = 0;

  for (const file of candidateFiles) {
    const read = readBoundedRegularFileV1(file, maxFileBytes);
    if (read.kind !== "ok") {
      skippedFiles += 1;
      errors.push(`Skipped ${basename(file)}: ${read.kind}`);
      continue;
    }
    try {
      const parsed = JSON.parse(read.bytes.toString("utf8")) as unknown;
      let items: readonly unknown[];
      if (Array.isArray(parsed)) {
        items = parsed;
      } else if (typeof parsed === "object" && parsed !== null) {
        const obj = parsed as { readonly advisories?: unknown; readonly vulns?: unknown };
        if (Array.isArray(obj.advisories)) items = obj.advisories;
        else if (Array.isArray(obj.vulns)) items = obj.vulns;
        else items = [obj];
      } else {
        items = [];
      }
      for (const item of items) {
        advisories.push(...mapOsvJsonToAdvisoriesV1(item));
      }
      filesLoaded += 1;
    } catch {
      skippedFiles += 1;
      errors.push(`Invalid JSON in OSV file: ${basename(file)}`);
    }
  }

  return { advisories, files_loaded: filesLoaded, skipped_files: skippedFiles, errors };
}

export interface PackageVersionChangeV1 {
  readonly ecosystem: LockEcosystemV1;
  readonly name: string;
  readonly from_version: string;
  readonly to_version: string;
  readonly purl_before: string;
  readonly purl_after: string;
}

export interface SupplyChainDeltaV1 {
  readonly added: readonly LockfilePackageV1[];
  readonly removed: readonly LockfilePackageV1[];
  readonly upgraded: readonly PackageVersionChangeV1[];
  readonly downgraded: readonly PackageVersionChangeV1[];
  readonly newly_introduced_advisories: readonly OfflineOsvMatchV1[];
  readonly resolved_advisories: readonly OfflineOsvMatchV1[];
}

/**
 * Computes deterministic lockfile dependency deltas (added, removed, upgraded, downgraded) and
 * newly introduced vs resolved OSV advisories between base and head states.
 */
export function computeSupplyChainDeltaV1(
  basePackages: readonly LockfilePackageV1[],
  headPackages: readonly LockfilePackageV1[],
  extraAdvisories: readonly OfflineOsvAdvisoryV1[] = [],
): SupplyChainDeltaV1 {
  const indexHighest = (pkgs: readonly LockfilePackageV1[]): Map<string, LockfilePackageV1> => {
    const map = new Map<string, LockfilePackageV1>();
    for (const pkg of pkgs) {
      const key = `${pkg.ecosystem}\0${pkg.name.toLowerCase()}`;
      const existing = map.get(key);
      if (existing === undefined || compareSemverV1(pkg.version, existing.version) > 0) {
        map.set(key, pkg);
      }
    }
    return map;
  };

  const baseMap = indexHighest(basePackages);
  const headMap = indexHighest(headPackages);
  const added: LockfilePackageV1[] = [];
  const removed: LockfilePackageV1[] = [];
  const upgraded: PackageVersionChangeV1[] = [];
  const downgraded: PackageVersionChangeV1[] = [];

  for (const [key, headPkg] of headMap) {
    const basePkg = baseMap.get(key);
    if (basePkg === undefined) {
      added.push(headPkg);
      continue;
    }
    const cmp = compareSemverV1(headPkg.version, basePkg.version);
    if (cmp !== 0) {
      const change: PackageVersionChangeV1 = {
        ecosystem: headPkg.ecosystem,
        name: headPkg.name,
        from_version: basePkg.version,
        to_version: headPkg.version,
        purl_before: basePkg.purl,
        purl_after: headPkg.purl,
      };
      if (cmp > 0) upgraded.push(change);
      else downgraded.push(change);
    }
  }
  for (const [key, basePkg] of baseMap) {
    if (!headMap.has(key)) removed.push(basePkg);
  }

  const sortByKey = <T>(items: T[], getKey: (item: T) => string): T[] =>
    items.sort((a, b) => Buffer.compare(Buffer.from(getKey(a), "utf8"), Buffer.from(getKey(b), "utf8")));

  const baseMatches = matchOfflineOsvAdvisoriesV1(basePackages, extraAdvisories);
  const headMatches = matchOfflineOsvAdvisoriesV1(headPackages, extraAdvisories);
  const matchKey = (m: OfflineOsvMatchV1): string => `${m.advisory.id}\0${m.package.ecosystem}\0${m.package.name.toLowerCase()}`;
  const baseMatchKeys = new Set(baseMatches.map(matchKey));
  const headMatchKeys = new Set(headMatches.map(matchKey));

  return {
    added: sortByKey(added, (p) => p.purl),
    removed: sortByKey(removed, (p) => p.purl),
    upgraded: sortByKey(upgraded, (c) => c.purl_after),
    downgraded: sortByKey(downgraded, (c) => c.purl_after),
    newly_introduced_advisories: headMatches.filter((m) => !baseMatchKeys.has(matchKey(m))),
    resolved_advisories: baseMatches.filter((m) => !headMatchKeys.has(matchKey(m))),
  };
}
