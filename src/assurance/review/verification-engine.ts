import { createHash } from "node:crypto";

import type { BlastRadiusReportV1, BlastRadiusTierV1, GitHistoryIntelV1 } from "../../intelligence/types.js";
import { escapeTerminalText } from "../../terminal-text.js";
import type { TaintStepV1 } from "../ast/cfg-taint.js";
import { findHiddenBidiAndPromptInjectionIssuesV1 } from "../ast/structural-parser.js";
import { isCleanInjectionScreenV1, screenObservationInjectionV1 } from "./injection-boundary.js";
import { MAX_OBSERVATION_BODY_CHARS, RAW_OBSERVATION_SCHEMA_VERSION } from "./raw-observation.js";

export type FindingVerificationStateV3 =
  | "CONFIRMED"
  | "STRONGLY_SUPPORTED"
  | "UNCONFIRMED"
  | "DISPUTED"
  | "REJECTED"
  | "EXTERNALLY_UNTESTABLE";

export type FindingSourceKindV3 = "deterministic" | "taint" | "external_sarif" | "ai_advisory";
export type CalibratedSeverityV3 = "critical" | "high" | "medium" | "low";

export interface CandidateFindingV3 {
  readonly source_kind: FindingSourceKindV3;
  readonly engine_id: string;
  readonly rule_id: string;
  readonly severity: CalibratedSeverityV3;
  readonly validation_hint: "VERIFIED" | "LIKELY" | "ADVISORY";
  readonly path: string;
  readonly line: number;
  readonly symbol?: string;
  readonly message: string;
  readonly remediation: string;
  readonly evidence_excerpt?: string;
  readonly taint_steps?: readonly TaintStepV1[];
  readonly requires_external_runtime?: boolean;
  readonly contradicted_by_evidence?: boolean;
}

export interface StructuredReviewFindingV3 {
  readonly finding_id: string;
  readonly semantic_fingerprint: string;
  readonly rule_id: string;
  readonly severity: CalibratedSeverityV3;
  readonly calibrated_severity: CalibratedSeverityV3;
  readonly confidence: number;
  readonly verification_state: Exclude<FindingVerificationStateV3, "REJECTED">;
  readonly blast_radius_tier: BlastRadiusTierV1;
  readonly path: string;
  readonly line: number;
  readonly symbol?: string;
  readonly message: string;
  readonly evidence_excerpt: string;
  readonly remediation: string;
  readonly corroborating_engines: readonly string[];
  readonly taint_steps?: readonly TaintStepV1[];
}

export interface LossAccountingEntryV3 {
  readonly rule_id: string;
  readonly engine_id: string;
  readonly path: string;
  readonly line: number;
  readonly reason_code: "OUT_OF_BOUNDS_LINE" | "MISSING_FILE" | "PROMPT_INJECTION_CONTAMINATED" | "DUPLICATE_CLUSTERED";
  readonly detail: string;
}

export interface VerificationSummaryV3 {
  readonly findings: readonly StructuredReviewFindingV3[];
  readonly loss_accounting: readonly LossAccountingEntryV3[];
  readonly state_counts: Readonly<Record<FindingVerificationStateV3, number>>;
}

const SOURCE_RANK: Readonly<Record<FindingSourceKindV3, number>> = {
  deterministic: 0,
  taint: 1,
  external_sarif: 2,
  ai_advisory: 3,
};

const ELEVATED_SEVERITY: Readonly<Record<CalibratedSeverityV3, CalibratedSeverityV3>> = {
  low: "medium",
  medium: "high",
  high: "critical",
  critical: "critical",
};

/**
 * Computes a line-number-independent semantic SHA-256 fingerprint for cross-revision finding
 * continuity using normalized file path, rule ID, enclosing symbol, and trimmed code content.
 */
export function computeSemanticFingerprintV3(input: {
  readonly rule_id: string;
  readonly path: string;
  readonly symbol?: string;
  readonly code_line: string;
}): string {
  const normPath = input.path.replace(/\\/gu, "/");
  const normCode = input.code_line.replace(/\s+/gu, " ").trim();
  return createHash("sha256")
    .update(`${input.rule_id}\0${normPath}\0${input.symbol ?? ""}\0${normCode}`, "utf8")
    .digest("hex");
}

function classifyClusterState(
  cluster: readonly CandidateFindingV3[],
  corroboratingEngines: readonly string[],
): { readonly state: Exclude<FindingVerificationStateV3, "REJECTED">; readonly baseConfidence: number } {
  const hasDetVerified = cluster.some(
    (c) => (c.source_kind === "deterministic" || c.source_kind === "taint") && c.validation_hint === "VERIFIED",
  );
  if (hasDetVerified) {
    return { state: "CONFIRMED", baseConfidence: corroboratingEngines.length >= 2 ? 0.97 : 0.92 };
  }
  const hasTrustedContradiction = cluster.some(
    (c) => c.contradicted_by_evidence === true && c.source_kind !== "ai_advisory",
  );
  const allAiClusterContradicted =
    cluster.every((c) => c.source_kind === "ai_advisory") &&
    cluster.some((c) => c.contradicted_by_evidence === true);
  if (hasTrustedContradiction || allAiClusterContradicted) {
    return { state: "DISPUTED", baseConfidence: 0.25 };
  }
  const hasTrustedExternalRuntime = cluster.some(
    (c) => c.requires_external_runtime === true && c.source_kind !== "ai_advisory",
  );
  const allAiExternalRuntime =
    cluster.every((c) => c.source_kind === "ai_advisory") &&
    cluster.some((c) => c.requires_external_runtime === true);
  if (hasTrustedExternalRuntime || allAiExternalRuntime) {
    return { state: "EXTERNALLY_UNTESTABLE", baseConfidence: 0.4 };
  }
  if (
    corroboratingEngines.length >= 2 ||
    cluster.some(
      (c) =>
        c.source_kind !== "ai_advisory" &&
        (c.validation_hint === "LIKELY" || c.source_kind === "external_sarif"),
    )
  ) {
    return { state: "STRONGLY_SUPPORTED", baseConfidence: corroboratingEngines.length >= 2 ? 0.85 : 0.75 };
  }
  return { state: "UNCONFIRMED", baseConfidence: 0.5 };
}

const ZERO_WIDTH_CONTROL_RE = /[\u200B-\u200D\uFEFF\u2060\u00AD]/u;
const DUMMY_HEAD_SHA = "0".repeat(40);
const SCREEN_CHUNK_OVERLAP = 128;
const SCREEN_CHUNK_STEP = MAX_OBSERVATION_BODY_CHARS - SCREEN_CHUNK_OVERLAP;

function isChunkInjectionDetected(chunk: string): boolean {
  if (chunk.trim().length === 0) {
    return false;
  }
  const screen = screenObservationInjectionV1({
    schema_version: RAW_OBSERVATION_SCHEMA_VERSION,
    authority: "NONE_UNTRUSTED",
    observation_id: "candidate-screen",
    producer_class: "MODEL",
    severity_hint: "unknown",
    category_hint: "finding",
    body: chunk,
    location_hint: null,
    rule_id: null,
    confidence: null,
    execution_binding: {
      engine_id: "verification-engine",
      binary_name: "ascout",
      observed_version: "0.6.0",
      profile_id: "strict",
      capsule_id: "cap-0",
      head_sha: DUMMY_HEAD_SHA,
    },
  });
  return !isCleanInjectionScreenV1(screen);
}

function hasPromptInjectionOrObfuscation(candidate: CandidateFindingV3): boolean {
  const screenedTexts: string[] = [
    candidate.message,
    candidate.remediation,
    candidate.rule_id,
    candidate.engine_id,
  ];
  if (candidate.symbol !== undefined) {
    screenedTexts.push(candidate.symbol);
  }
  if (candidate.source_kind === "ai_advisory") {
    if (candidate.evidence_excerpt !== undefined) {
      screenedTexts.push(candidate.evidence_excerpt);
    }
    for (const step of candidate.taint_steps ?? []) {
      if (step.symbol !== undefined) {
        screenedTexts.push(step.symbol);
      }
      screenedTexts.push(step.snippet);
    }
  }
  if (findHiddenBidiAndPromptInjectionIssuesV1(screenedTexts).length > 0) {
    return true;
  }
  if (screenedTexts.some((t) => ZERO_WIDTH_CONTROL_RE.test(t))) {
    return true;
  }
  for (const rawText of screenedTexts) {
    for (let offset = 0; offset < rawText.length; offset += SCREEN_CHUNK_STEP) {
      const chunk = rawText.slice(offset, offset + MAX_OBSERVATION_BODY_CHARS);
      if (isChunkInjectionDetected(chunk)) {
        return true;
      }
      if (offset + MAX_OBSERVATION_BODY_CHARS >= rawText.length) {
        break;
      }
    }
  }
  return false;
}

/**
 * Validates candidate locations and injection safety, clusters overlapping detections within
 * `clusterLineWindow`, assigns the 6-state verification verdict, tracks loss accounting, and
 * calibrates severity/confidence using repository blast radius and git churn.
 */
export function verifyAndClusterFindingsV3(
  candidates: readonly CandidateFindingV3[],
  options: {
    readonly fileContents: ReadonlyMap<string, string>;
    readonly verifiedLockfilePaths?: ReadonlySet<string>;
    readonly blastRadius?: BlastRadiusReportV1;
    readonly gitHistory?: GitHistoryIntelV1;
    readonly clusterLineWindow?: number;
  },
): VerificationSummaryV3 {
  const clusterWindow = options.clusterLineWindow ?? 5;
  const normalizedContents = new Map<string, string>();
  for (const [k, v] of options.fileContents.entries()) {
    normalizedContents.set(k.replace(/\\/gu, "/"), v);
  }
  const normalizedLockfiles = new Set<string>();
  for (const p of options.verifiedLockfilePaths ?? []) {
    normalizedLockfiles.add(p.replace(/\\/gu, "/"));
  }
  const normalizedGitHistoryFiles = new Map<
    string,
    GitHistoryIntelV1["files"][string]
  >();
  if (options.gitHistory !== undefined) {
    for (const [k, v] of Object.entries(options.gitHistory.files)) {
      normalizedGitHistoryFiles.set(k.replace(/\\/gu, "/"), v);
    }
  }
  const linesCache = new Map<string, readonly string[]>();
  const getLines = (path: string): readonly string[] | null => {
    const cached = linesCache.get(path);
    if (cached !== undefined) return cached;
    const content = normalizedContents.get(path);
    if (content === undefined) return null;
    const split = content.split("\n");
    linesCache.set(path, split);
    return split;
  };

  const stateCounts: Record<FindingVerificationStateV3, number> = {
    CONFIRMED: 0,
    STRONGLY_SUPPORTED: 0,
    UNCONFIRMED: 0,
    DISPUTED: 0,
    REJECTED: 0,
    EXTERNALLY_UNTESTABLE: 0,
  };
  const lossAccounting: LossAccountingEntryV3[] = [];
  const validated: CandidateFindingV3[] = [];

  for (const rawCandidate of candidates) {
    const normPath = rawCandidate.path.replace(/\\/gu, "/");
    const isVerifiedOversizedLockfile =
      rawCandidate.engine_id === "engine:ascout-supply-chain" &&
      rawCandidate.source_kind === "deterministic" &&
      normalizedLockfiles.has(normPath);
    const lines = getLines(normPath);
    if (lines === null && !isVerifiedOversizedLockfile) {
      stateCounts.REJECTED += 1;
      lossAccounting.push({
        rule_id: escapeTerminalText(rawCandidate.rule_id),
        engine_id: escapeTerminalText(rawCandidate.engine_id),
        path: escapeTerminalText(normPath),
        line: rawCandidate.line,
        reason_code: "MISSING_FILE",
        detail: escapeTerminalText(`Candidate path '${normPath}' is not present in verified file contents.`),
      });
      continue;
    }
    const isOutOfBounds =
      !Number.isInteger(rawCandidate.line) ||
      rawCandidate.line < 1 ||
      (lines !== null && rawCandidate.line > lines.length);
    if (isOutOfBounds) {
      const boundsLabel = lines === null ? "[1, inf)" : `[1, ${lines.length}]`;
      stateCounts.REJECTED += 1;
      lossAccounting.push({
        rule_id: escapeTerminalText(rawCandidate.rule_id),
        engine_id: escapeTerminalText(rawCandidate.engine_id),
        path: escapeTerminalText(normPath),
        line: rawCandidate.line,
        reason_code: "OUT_OF_BOUNDS_LINE",
        detail: `Line ${rawCandidate.line} is outside valid file bounds ${boundsLabel}.`,
      });
      continue;
    }
    if (hasPromptInjectionOrObfuscation(rawCandidate)) {
      stateCounts.REJECTED += 1;
      lossAccounting.push({
        rule_id: escapeTerminalText(rawCandidate.rule_id),
        engine_id: escapeTerminalText(rawCandidate.engine_id),
        path: escapeTerminalText(normPath),
        line: rawCandidate.line,
        reason_code: "PROMPT_INJECTION_CONTAMINATED",
        detail: "Candidate diagnostic text failed prompt-injection/BiDi control screening.",
      });
      continue;
    }
    validated.push({ ...rawCandidate, path: normPath });
  }

  validated.sort((a, b) => {
    const keyA = `${a.path}\0${a.rule_id}\0${String(a.line).padStart(8, "0")}\0${SOURCE_RANK[a.source_kind]}\0${a.engine_id}`;
    const keyB = `${b.path}\0${b.rule_id}\0${String(b.line).padStart(8, "0")}\0${SOURCE_RANK[b.source_kind]}\0${b.engine_id}`;
    return Buffer.compare(Buffer.from(keyA, "utf8"), Buffer.from(keyB, "utf8"));
  });

  const clusters: { primary: CandidateFindingV3; members: CandidateFindingV3[] }[] = [];
  for (const item of validated) {
    const match = clusters.find(
      (c) =>
        c.primary.path === item.path &&
        c.primary.rule_id === item.rule_id &&
        Math.abs(c.primary.line - item.line) <= clusterWindow,
    );
    if (match !== undefined) {
      match.members.push(item);
      let clustered = item;
      if (SOURCE_RANK[item.source_kind] < SOURCE_RANK[match.primary.source_kind]) {
        clustered = match.primary;
        match.primary = item;
      }
      lossAccounting.push({
        rule_id: escapeTerminalText(clustered.rule_id),
        engine_id: escapeTerminalText(clustered.engine_id),
        path: escapeTerminalText(clustered.path),
        line: clustered.line,
        reason_code: "DUPLICATE_CLUSTERED",
        detail: escapeTerminalText(`Merged into cluster anchored at ${match.primary.path}:${match.primary.line}.`),
      });
    } else {
      clusters.push({ primary: item, members: [item] });
    }
  }

  const blastAffected = new Set<string>([
    ...(options.blastRadius?.changed_files ?? []).map((p) => p.replace(/\\/gu, "/")),
    ...(options.blastRadius?.impacted_files ?? []).map((p) => p.replace(/\\/gu, "/")),
  ]);

  const findings: StructuredReviewFindingV3[] = [];
  for (const cluster of clusters) {
    const primary = cluster.primary;
    const engines = [...new Set(cluster.members.map((m) => escapeTerminalText(m.engine_id)))].sort((a, b) =>
      Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")),
    );
    const { state, baseConfidence } = classifyClusterState(cluster.members, engines);
    stateCounts[state] += 1;

    const linesForPrimary = getLines(primary.path);
    const codeLine = linesForPrimary === null ? "" : linesForPrimary[primary.line - 1]!;
    const excerpt = escapeTerminalText(primary.evidence_excerpt ?? codeLine.trim()).slice(0, 240);
    const semanticFingerprint = computeSemanticFingerprintV3({
      rule_id: primary.rule_id,
      path: primary.path,
      ...(primary.symbol === undefined ? {} : { symbol: primary.symbol }),
      code_line: codeLine,
    });

    const blastTier: BlastRadiusTierV1 =
      options.blastRadius !== undefined && blastAffected.has(primary.path) ? options.blastRadius.blast_radius : "LOW";
    const fileHist = normalizedGitHistoryFiles.get(primary.path);
    const isHighRiskHotspot = fileHist !== undefined && fileHist.commit_count >= 3 && fileHist.fix_ratio >= 0.5;
    const elevate = blastTier === "HIGH" || blastTier === "CRITICAL" || isHighRiskHotspot;
    const calibratedSeverity = elevate ? ELEVATED_SEVERITY[primary.severity] : primary.severity;
    const confidence = Number(Math.min(0.99, elevate ? baseConfidence + 0.03 : baseConfidence).toFixed(2));
    const rawTaintSteps = cluster.members.find((m) => m.taint_steps !== undefined)?.taint_steps;
    let taintSteps: readonly TaintStepV1[] | undefined;
    if (rawTaintSteps !== undefined) {
      taintSteps = rawTaintSteps.map((s) => ({
        kind: s.kind,
        line: s.line,
        ...(s.symbol === undefined ? {} : { symbol: escapeTerminalText(s.symbol) }),
        snippet: escapeTerminalText(s.snippet),
      }));
    }
    const findingId = createHash("sha256")
      .update(`${semanticFingerprint}\0${primary.line}\0${state}`, "utf8")
      .digest("hex")
      .slice(0, 24);

    findings.push({
      finding_id: findingId,
      semantic_fingerprint: semanticFingerprint,
      rule_id: escapeTerminalText(primary.rule_id),
      severity: primary.severity,
      calibrated_severity: calibratedSeverity,
      confidence,
      verification_state: state,
      blast_radius_tier: blastTier,
      path: escapeTerminalText(primary.path),
      line: primary.line,
      ...(primary.symbol === undefined ? {} : { symbol: escapeTerminalText(primary.symbol) }),
      message: escapeTerminalText(primary.message),
      evidence_excerpt: excerpt,
      remediation: escapeTerminalText(primary.remediation),
      corroborating_engines: engines,
      ...(taintSteps === undefined ? {} : { taint_steps: taintSteps }),
    });
  }

  lossAccounting.sort((left, right) => {
    const aKey = `${left.path}\0${String(left.line).padStart(8, "0")}\0${left.reason_code}\0${left.rule_id}\0${left.engine_id}`;
    const bKey = `${right.path}\0${String(right.line).padStart(8, "0")}\0${right.reason_code}\0${right.rule_id}\0${right.engine_id}`;
    return Buffer.compare(Buffer.from(aKey, "utf8"), Buffer.from(bKey, "utf8"));
  });

  findings.sort((left, right) => {
    const aKey = `${left.path}\0${String(left.line).padStart(8, "0")}\0${left.rule_id}\0${left.finding_id}`;
    const bKey = `${right.path}\0${String(right.line).padStart(8, "0")}\0${right.rule_id}\0${right.finding_id}`;
    return Buffer.compare(Buffer.from(aKey, "utf8"), Buffer.from(bKey, "utf8"));
  });

  return {
    findings,
    loss_accounting: lossAccounting,
    state_counts: stateCounts,
  };
}
