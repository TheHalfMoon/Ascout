import { lstatSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { redactSecretMarkers } from "../../browser/secret-markers.js";
import { composeSourceState } from "../../check.js";
import { redactLocalPathFromError } from "../../command-functions.js";
import { canonicalRepositoryRoot } from "../../discovery.js";
import { readBoundedRegularFileV1, redactEvidenceTextV1 } from "../../evidence/cas-store.js";
import {
  EVIDENCE_KINDS,
  isValidEvidenceIdV1,
  listEvidenceManifestsV1,
  recordEvidenceV1,
  verifyEvidenceV1,
  type EvidenceKindV1,
  type EvidenceManifestV1,
  type EvidenceSourceIdentityV1,
} from "../../evidence/manifest.js";
import { readWorkingTreeComparison, refuseUnsupportedRepository } from "../../git.js";
import type { SourceStateV1 } from "../../receipt/model.js";
import { M1_RECOGNIZED_SECRET_ENV_NAMES, selectedSecretValues } from "../../redact.js";
import { escapeTerminalText } from "../../terminal-text.js";
import { ASCOUT_PACKAGE_VERSION } from "../../version.js";

export const CLAIM_VERIFY_SCHEMA_VERSION = 1 as const;
export const CLAIM_PREDICATE_KINDS = [
  "files_changed",
  "tests_passed",
  "no_regressions",
  "security_clean",
  "browser_verified",
  "runtime_healthy",
  "evidence_recorded",
] as const;

export type ClaimPredicateKindV1 = (typeof CLAIM_PREDICATE_KINDS)[number];
export type ClaimPredicateStatusV1 = "VERIFIED" | "REFUTED" | "INCOMPLETE" | "NOT_VERIFIED";
export type ClaimVerifyVerdictV1 =
  | "VERIFIED"
  | "REFUTED"
  | "PARTIALLY_VERIFIED"
  | "INCOMPLETE"
  | "NOT_VERIFIED";

const MAX_CLAIMS_FILE_BYTES = 256 * 1024;
const MAX_CLAIMS_COUNT = 64;
const MAX_PATHS_PER_CLAIM = 256;

export interface ClaimPredicateInputV1 {
  readonly id?: string;
  readonly kind: ClaimPredicateKindV1;
  readonly statement?: string;
  readonly paths?: readonly string[];
  readonly exact?: boolean;
  readonly evidence_id?: string;
  readonly kinds?: readonly EvidenceKindV1[];
}

export interface ClaimInputManifestV1 {
  readonly version: 1;
  readonly agent?: string;
  readonly claims: readonly ClaimPredicateInputV1[];
}

export interface ClaimPredicateResultV1 {
  readonly id: string;
  readonly kind: ClaimPredicateKindV1;
  readonly status: ClaimPredicateStatusV1;
  readonly reason_code: string;
  readonly detail: string;
  readonly supporting_evidence_refs: readonly string[];
  readonly contradicting_evidence_refs: readonly string[];
}

export interface ClaimVerifyReportV1 {
  readonly schema_version: typeof CLAIM_VERIFY_SCHEMA_VERSION;
  readonly kind: "verify";
  readonly ascout_version: string;
  readonly claims_path: string;
  readonly agent: string | null;
  readonly source_identity: string;
  readonly source_drifted: boolean;
  readonly verdict: ClaimVerifyVerdictV1;
  readonly exit_code: 0 | 1 | 3 | 4;
  readonly reason_code: string;
  readonly reason_text: string;
  readonly predicates: readonly ClaimPredicateResultV1[];
  readonly supporting_evidence_refs: readonly string[];
  readonly contradicting_evidence_refs: readonly string[];
  readonly evidence_id?: string;
}

export type ClaimManifestLoadResultV1 =
  | { readonly kind: "ok"; readonly pathRel: string; readonly manifest: ClaimInputManifestV1 }
  | { readonly kind: "error"; readonly message: string };

export interface VerifyClaimsOptionsV1 {
  readonly record?: boolean;
  readonly readSourceState?: (repoRoot: string) => SourceStateV1;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function internalDirLabel(relPath: string): ".git/" | ".ascout/" | null {
  const lower = relPath.toLowerCase();
  if (lower === ".git" || lower.startsWith(".git/")) return ".git/";
  if (lower === ".ascout" || lower.startsWith(".ascout/")) return ".ascout/";
  return null;
}

function activeSecretValuesV1(): readonly string[] {
  return selectedSecretValues(process.env, {
    recognized_names: M1_RECOGNIZED_SECRET_ENV_NAMES,
    configured_names: [],
    minimum_value_bytes: 8,
  });
}

function findEnclosingRepoRootV1(startDir: string): string | null {
  let cur = startDir;
  while (true) {
    if (lstatSync(join(cur, ".git"), { bigint: true, throwIfNoEntry: false }) !== undefined) {
      return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** Redacts local paths, recognized env tokens, secret markers, and terminal controls from text. */
export function sanitizeAssuranceTextV1(raw: string, repoRoot: string): string {
  const redPath = redactLocalPathFromError(raw, repoRoot);
  const exactRed = redactEvidenceTextV1(redPath, activeSecretValuesV1(), { repoRoot }).text;
  return escapeTerminalText(redactSecretMarkers(exactRed));
}

/** Sanitizes an operational error message for single-line stderr rendering without leaking paths or secrets. */
export function sanitizeAssuranceErrorV1(error: unknown, repoRoot: string): string {
  let effectiveRoot = resolve(repoRoot);
  try {
    effectiveRoot = canonicalRepositoryRoot(repoRoot);
  } catch {
    // Missing or unreadable cwd falls back to resolved path for enclosing-repo lookup.
  }
  const enclosingRoot = findEnclosingRepoRootV1(effectiveRoot);
  let msg = redactLocalPathFromError(error, effectiveRoot);
  if (repoRoot !== effectiveRoot) {
    msg = redactLocalPathFromError(msg, repoRoot);
  }
  if (enclosingRoot !== null && enclosingRoot !== effectiveRoot) {
    msg = redactLocalPathFromError(msg, enclosingRoot);
  }
  const singleLine = msg.split("\n")[0]!;
  const exactRed = redactEvidenceTextV1(singleLine, activeSecretValuesV1(), {
    repoRoot: enclosingRoot ?? effectiveRoot,
  }).text;
  return escapeTerminalText(redactSecretMarkers(exactRed));
}

function normalizeClaimPathV1(rawPath: string): string | null {
  if (rawPath.length === 0 || rawPath.includes("\0") || isAbsolute(rawPath) || /^[A-Za-z]:/u.test(rawPath)) {
    return null;
  }
  const normalized = rawPath.replace(/\\/gu, "/").replace(/^(?:\.\/)+/u, "");
  if (normalized.split("/").some((seg) => /^(?:\.\.?|)$/u.test(seg) || /^[A-Za-z]:/u.test(seg))) return null;
  return normalized;
}

type ContainedPathCheckResultV1 =
  | { readonly kind: "ok"; readonly pathRel: string; readonly realAbs: string }
  | { readonly kind: "error"; readonly message: string };

function validateContainedClaimPathV1(
  canonicalRoot: string,
  rawPath: string,
  label: string,
  mustExistFile: boolean,
): ContainedPathCheckResultV1 {
  const pathRel = normalizeClaimPathV1(rawPath);
  if (pathRel === null) {
    return { kind: "error", message: `${label} must be a safe repository-relative file: ${rawPath}` };
  }
  const internalLabel = internalDirLabel(pathRel);
  if (internalLabel !== null) {
    return { kind: "error", message: `${label} must not reside inside internal ${internalLabel}: ${pathRel}` };
  }

  const parts = pathRel.split("/");
  let cur = canonicalRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cur = join(cur, parts[i]!);
    const st = lstatSync(cur, { bigint: true, throwIfNoEntry: false });
    if (st === undefined) {
      if (mustExistFile) {
        return { kind: "error", message: `${label} not found: ${pathRel}` };
      }
      break;
    }
    if (st.isSymbolicLink()) {
      return { kind: "error", message: `${label} must not traverse a symbolic link or junction: ${pathRel}` };
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      return { kind: "error", message: `${label} parent path is not a directory: ${pathRel}` };
    }
  }

  return { kind: "ok", pathRel, realAbs: resolve(canonicalRoot, pathRel) };
}

function isSafeEvidenceIdV1(rawId: string): boolean {
  return !rawId.includes("\0") && !rawId.includes("..") && isValidEvidenceIdV1(rawId);
}

/**
 * Loads and schema-validates an agent completion claim manifest strictly contained within
 * `repoRoot`.
 */
export function loadClaimManifestV1(repoRoot: string, rawPath: string): ClaimManifestLoadResultV1 {
  const canonicalRoot = canonicalRepositoryRoot(repoRoot);
  const pathCheck = validateContainedClaimPathV1(canonicalRoot, rawPath, "Claims path", true);
  if (pathCheck.kind === "error") {
    return pathCheck;
  }

  const read = readBoundedRegularFileV1(pathCheck.realAbs, MAX_CLAIMS_FILE_BYTES);
  if (read.kind !== "ok") {
    return { kind: "error", message: `Claims file could not be read (${read.kind}): ${pathCheck.pathRel}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(read.bytes.toString("utf8"));
  } catch {
    return { kind: "error", message: `Malformed JSON in claims file: ${pathCheck.pathRel}` };
  }
  if (!isPlainRecord(parsed) || parsed.version !== 1) {
    return { kind: "error", message: "Claims manifest must be a JSON object with version: 1." };
  }
  if (parsed.agent !== undefined && typeof parsed.agent !== "string") {
    return { kind: "error", message: "Claims manifest agent must be a string." };
  }
  if (!Array.isArray(parsed.claims) || parsed.claims.length > MAX_CLAIMS_COUNT) {
    return { kind: "error", message: `Claims manifest claims must be an array of at most ${MAX_CLAIMS_COUNT} items.` };
  }

  const normalizedClaims: ClaimPredicateInputV1[] = [];
  for (let i = 0; i < parsed.claims.length; i += 1) {
    const item = parsed.claims[i];
    if (!isPlainRecord(item) || typeof item.kind !== "string") {
      return { kind: "error", message: `claims[${i}] must be a JSON object with a string kind.` };
    }
    if (!(CLAIM_PREDICATE_KINDS as readonly string[]).includes(item.kind)) {
      return { kind: "error", message: `claims[${i}].kind is unsupported: ${item.kind}` };
    }
    if (item.id !== undefined && (typeof item.id !== "string" || item.id.trim() === "")) {
      return { kind: "error", message: `claims[${i}].id must be a non-empty string when provided.` };
    }
    if (item.statement !== undefined && typeof item.statement !== "string") {
      return { kind: "error", message: `claims[${i}].statement must be a string when provided.` };
    }
    const kind = item.kind as ClaimPredicateKindV1;
    const id = typeof item.id === "string" ? item.id.trim() : `claim-${i + 1}`;

    let paths: string[] | undefined;
    if (kind === "files_changed") {
      if (!Array.isArray(item.paths) || item.paths.length === 0 || item.paths.length > MAX_PATHS_PER_CLAIM) {
        return { kind: "error", message: `claims[${i}].paths must contain 1..${MAX_PATHS_PER_CLAIM} paths.` };
      }
      paths = [];
      for (const rawEntry of item.paths) {
        if (typeof rawEntry !== "string") {
          return { kind: "error", message: `claims[${i}].paths entries must be strings.` };
        }
        const entryCheck = validateContainedClaimPathV1(canonicalRoot, rawEntry, `claims[${i}].paths entry`, false);
        if (entryCheck.kind === "error") {
          return entryCheck;
        }
        paths.push(entryCheck.pathRel);
      }
    }

    if (item.exact !== undefined && typeof item.exact !== "boolean") {
      return { kind: "error", message: `claims[${i}].exact must be a boolean.` };
    }
    if (item.evidence_id !== undefined) {
      if (typeof item.evidence_id !== "string" || !isSafeEvidenceIdV1(item.evidence_id.trim())) {
        return { kind: "error", message: `claims[${i}].evidence_id must be a valid evidence id.` };
      }
    }
    let kinds: EvidenceKindV1[] | undefined;
    if (item.kinds !== undefined) {
      if (
        !Array.isArray(item.kinds) ||
        item.kinds.length === 0 ||
        item.kinds.some((k) => typeof k !== "string" || !(EVIDENCE_KINDS as readonly string[]).includes(k))
      ) {
        return { kind: "error", message: `claims[${i}].kinds must contain valid Ascout evidence kinds.` };
      }
      kinds = [...new Set(item.kinds as readonly EvidenceKindV1[])];
    }

    normalizedClaims.push({
      id,
      kind,
      ...(typeof item.statement === "string" ? { statement: item.statement } : {}),
      ...(paths === undefined ? {} : { paths: [...new Set(paths)].sort() }),
      ...(item.exact === undefined ? {} : { exact: item.exact }),
      ...(typeof item.evidence_id === "string" ? { evidence_id: item.evidence_id.trim() } : {}),
      ...(kinds === undefined ? {} : { kinds }),
    });
  }

  return {
    kind: "ok",
    pathRel: pathCheck.pathRel,
    manifest: {
      version: 1,
      ...(typeof parsed.agent === "string" ? { agent: parsed.agent } : {}),
      claims: normalizedClaims,
    },
  };
}

/** Returns whether an evidence manifest matches the repository's current head and worktree digest. */
export function manifestMatchesSourceV1(manifest: EvidenceManifestV1, source: SourceStateV1): boolean {
  return (
    manifest.source.head_sha !== null &&
    manifest.source.worktree_tree_digest !== null &&
    manifest.source.head_sha === source.head_sha &&
    manifest.source.worktree_tree_digest === source.tree_digest
  );
}

/** Returns whether repository identity, HEAD, or worktree digest changed between two captures. */
export function hasSourceDriftedV1(start: SourceStateV1, end: SourceStateV1): boolean {
  return (
    end.repository_id !== start.repository_id ||
    end.head_sha !== start.head_sha ||
    end.tree_digest !== start.tree_digest
  );
}

function evaluateManifestBackedPredicate(
  id: string,
  claimKind: ClaimPredicateKindV1,
  targetKinds: readonly EvidenceKindV1[],
  targetEvidenceId: string | undefined,
  allowDeterministicRefutation: boolean,
  source: SourceStateV1,
  manifests: readonly EvidenceManifestV1[],
  statusById: ReadonlyMap<string, string>,
  storeTampered: boolean,
): ClaimPredicateResultV1 {
  const candidates = targetEvidenceId !== undefined
    ? manifests.filter((m) => m.evidence_id === targetEvidenceId && targetKinds.includes(m.kind))
    : manifests.filter((m) => targetKinds.includes(m.kind));

  if (candidates.length === 0) {
    return {
      id,
      kind: claimKind,
      status: storeTampered ? "INCOMPLETE" : "NOT_VERIFIED",
      reason_code: storeTampered ? "EVIDENCE_STORE_TAMPERED" : "MISSING_EVIDENCE",
      detail: storeTampered
        ? "Evidence store failed integrity verification before evaluating this predicate."
        : `No recorded evidence found for ${targetKinds.join("/")}.`,
      supporting_evidence_refs: [],
      contradicting_evidence_refs: [],
    };
  }

  const bound = candidates.filter((m) => manifestMatchesSourceV1(m, source));
  if (bound.length === 0) {
    return {
      id,
      kind: claimKind,
      status: "INCOMPLETE",
      reason_code: "STALE_EVIDENCE",
      detail: `Latest ${targetKinds.join("/")} evidence is bound to a different repository state.`,
      supporting_evidence_refs: [],
      contradicting_evidence_refs: [],
    };
  }

  const untrusted = bound.find((m) => statusById.get(m.evidence_id) !== "CONTENT_INTEGRITY_VERIFIED");
  if (untrusted !== undefined || storeTampered) {
    const flagged = untrusted ?? bound[0]!;
    return {
      id,
      kind: claimKind,
      status: "INCOMPLETE",
      reason_code: "TAMPERED_EVIDENCE",
      detail: `Evidence ${flagged.evidence_id} failed local integrity verification.`,
      supporting_evidence_refs: [],
      contradicting_evidence_refs: [],
    };
  }

  const failing = bound.filter((m) => m.exit_code === 1);
  if (failing.length > 0) {
    const primary = failing[0]!;
    if (allowDeterministicRefutation) {
      return {
        id,
        kind: claimKind,
        status: "REFUTED",
        reason_code: "CONTRADICTED_BY_DETERMINISTIC_EVIDENCE",
        detail: `Source-bound deterministic ${primary.kind} evidence ${primary.evidence_id} failed (exit 1).`,
        supporting_evidence_refs: [],
        contradicting_evidence_refs: failing.map((m) => m.evidence_id),
      };
    }
    return {
      id,
      kind: claimKind,
      status: "INCOMPLETE",
      reason_code: "HEURISTIC_FINDINGS_CANNOT_REFUTE",
      detail: `Heuristic/scanner ${primary.kind} evidence ${primary.evidence_id} reported findings; cannot prove clean or emit REFUTED.`,
      supporting_evidence_refs: [],
      contradicting_evidence_refs: [],
    };
  }

  const incomplete = bound.find((m) => m.exit_code !== 0 && bound.find((k) => k.kind === m.kind) === m);
  if (incomplete !== undefined) {
    return {
      id,
      kind: claimKind,
      status: "INCOMPLETE",
      reason_code: "EVIDENCE_INCOMPLETE",
      detail: `Source-bound ${incomplete.kind} evidence ${incomplete.evidence_id} ended incomplete (exit ${incomplete.exit_code}).`,
      supporting_evidence_refs: [],
      contradicting_evidence_refs: [],
    };
  }

  const selected = bound[0]!;
  return {
    id,
    kind: claimKind,
    status: "VERIFIED",
    reason_code: "EVIDENCE_VERIFIED",
    detail: `Source-bound ${selected.kind} evidence ${selected.evidence_id} passed.`,
    supporting_evidence_refs: [selected.evidence_id],
    contradicting_evidence_refs: [],
  };
}

/**
 * Verifies structured AI agent completion claims against live Git state and tamper-checked CAS
 * evidence manifests, strictly enforcing Amendment A10 Clause 3 Qualified Contradiction rules.
 */
export async function verifyClaimsV1(
  repoRoot: string,
  claimsPathRel: string,
  manifest: ClaimInputManifestV1,
  options: VerifyClaimsOptionsV1 = {},
): Promise<ClaimVerifyReportV1> {
  const canonicalRoot = canonicalRepositoryRoot(repoRoot);
  refuseUnsupportedRepository(canonicalRoot);

  const claimsCheck = validateContainedClaimPathV1(canonicalRoot, claimsPathRel, "Claims path", false);
  if (claimsCheck.kind === "error") {
    throw new Error(claimsCheck.message);
  }
  const safeClaimsRel = sanitizeAssuranceTextV1(claimsCheck.pathRel, canonicalRoot);

  const readSource = options.readSourceState ?? composeSourceState;
  const startSource = readSource(canonicalRoot);
  const startEvidenceSource: EvidenceSourceIdentityV1 = {
    head_sha: startSource.head_sha,
    detached: startSource.detached,
    worktree_tree_digest: startSource.tree_digest,
    dirty: startSource.unstaged_changed_count > 0 || startSource.included_untracked_count > 0,
  };
  const sourceIdentity = `${startSource.head_sha}:${startSource.tree_digest}`;
  const comparison = readWorkingTreeComparison(canonicalRoot, startSource.head_sha);
  const actualChangedPaths = new Set<string>(comparison.changed_files.map((item) => item.path));
  const gitRef = `git:working-tree-comparison:${startSource.head_sha}:${startSource.tree_digest}`;

  const listed = listEvidenceManifestsV1(canonicalRoot);
  const verifiedStore = verifyEvidenceV1(canonicalRoot, "all");
  const statusById = new Map<string, string>(verifiedStore.items.map((item) => [item.evidence_id, item.status]));
  const storeTampered = verifiedStore.status === "TAMPERED";

  const results: ClaimPredicateResultV1[] = [];
  for (let i = 0; i < manifest.claims.length; i += 1) {
    const predicate = manifest.claims[i]!;
    const rawId = typeof predicate.id === "string" && predicate.id.trim() !== "" ? predicate.id.trim() : `claim-${i + 1}`;
    const id = sanitizeAssuranceTextV1(rawId, canonicalRoot);
    if (predicate.evidence_id !== undefined && (typeof predicate.evidence_id !== "string" || !isSafeEvidenceIdV1(predicate.evidence_id))) {
      throw new Error(`Invalid predicate evidence_id: ${String(predicate.evidence_id)}`);
    }
    if (predicate.kind === "files_changed") {
      if (!Array.isArray(predicate.paths) || predicate.paths.length === 0) {
        throw new Error("files_changed predicate must include at least one contained path.");
      }
      const claimed: string[] = [];
      for (const rawEntry of predicate.paths) {
        if (typeof rawEntry !== "string") {
          throw new Error("files_changed path entries must be strings.");
        }
        const entryCheck = validateContainedClaimPathV1(canonicalRoot, rawEntry, "files_changed path", false);
        if (entryCheck.kind === "error") {
          throw new Error(entryCheck.message);
        }
        claimed.push(entryCheck.pathRel);
      }
      const uniqueClaimed = [...new Set(claimed)];
      const missing = uniqueClaimed.filter((p) => !actualChangedPaths.has(p));
      const extraMismatch = predicate.exact === true && actualChangedPaths.size !== uniqueClaimed.length;
      if (missing.length === 0 && !extraMismatch) {
        results.push({
          id,
          kind: "files_changed",
          status: "VERIFIED",
          reason_code: "FILES_CHANGED_VERIFIED",
          detail: `All ${uniqueClaimed.length} claimed path(s) exist in live Git working tree comparison.`,
          supporting_evidence_refs: [gitRef],
          contradicting_evidence_refs: [],
        });
      } else {
        const msg = missing.length > 0
          ? `Claimed path(s) absent from live Git diff: ${missing.map((m) => sanitizeAssuranceTextV1(m, canonicalRoot)).join(", ")}`
          : `Claimed exact changed file count (${uniqueClaimed.length}) contradicts actual (${actualChangedPaths.size}).`;
        results.push({
          id,
          kind: "files_changed",
          status: "REFUTED",
          reason_code: "FILES_CHANGED_CONTRADICTED",
          detail: msg,
          supporting_evidence_refs: [],
          contradicting_evidence_refs: [gitRef],
        });
      }
      continue;
    }

    if (predicate.kind === "tests_passed" || predicate.kind === "no_regressions") {
      results.push(
        evaluateManifestBackedPredicate(
          id,
          predicate.kind,
          ["check", "test"],
          predicate.evidence_id,
          true,
          startSource,
          listed.manifests,
          statusById,
          storeTampered,
        ),
      );
      continue;
    }

    if (predicate.kind === "browser_verified") {
      results.push(
        evaluateManifestBackedPredicate(
          id,
          predicate.kind,
          ["browser"],
          predicate.evidence_id,
          true,
          startSource,
          listed.manifests,
          statusById,
          storeTampered,
        ),
      );
      continue;
    }

    if (predicate.kind === "runtime_healthy") {
      results.push(
        evaluateManifestBackedPredicate(
          id,
          predicate.kind,
          ["runtime"],
          predicate.evidence_id,
          true,
          startSource,
          listed.manifests,
          statusById,
          storeTampered,
        ),
      );
      continue;
    }

    if (predicate.kind === "security_clean") {
      results.push(
        evaluateManifestBackedPredicate(
          id,
          predicate.kind,
          ["security"],
          predicate.evidence_id,
          false,
          startSource,
          listed.manifests,
          statusById,
          storeTampered,
        ),
      );
      continue;
    }

    if (predicate.kind !== "evidence_recorded") {
      throw new Error(`Unsupported claim predicate kind: ${String(predicate.kind)}`);
    }
    const rawKinds = predicate.kinds === undefined ? ["check"] : predicate.kinds;
    if (
      !Array.isArray(rawKinds) ||
      rawKinds.length === 0 ||
      rawKinds.some((k) => typeof k !== "string" || !(EVIDENCE_KINDS as readonly string[]).includes(k))
    ) {
      throw new Error("evidence_recorded predicate requires a non-empty list of valid evidence kinds.");
    }
    const requiredKinds = [...new Set(rawKinds as readonly EvidenceKindV1[])];
    const supporting: string[] = [];
    let failedReason: string | null = null;
    let missingKind = false;
    for (const reqKind of requiredKinds) {
      const sub = evaluateManifestBackedPredicate(
        id,
        "evidence_recorded",
        [reqKind],
        predicate.evidence_id,
        reqKind !== "security",
        startSource,
        listed.manifests,
        statusById,
        storeTampered,
      );
      if (sub.status === "VERIFIED") {
        supporting.push(...sub.supporting_evidence_refs);
      } else if (sub.status === "NOT_VERIFIED") {
        missingKind = true;
      } else {
        failedReason = sub.detail;
      }
    }
    if (failedReason !== null) {
      results.push({
        id,
        kind: "evidence_recorded",
        status: "INCOMPLETE",
        reason_code: "RECORDED_EVIDENCE_INVALID",
        detail: failedReason,
        supporting_evidence_refs: [],
        contradicting_evidence_refs: [],
      });
    } else if (missingKind) {
      results.push({
        id,
        kind: "evidence_recorded",
        status: "NOT_VERIFIED",
        reason_code: "MISSING_EVIDENCE",
        detail: `Required recorded evidence missing for kind(s): ${requiredKinds.join(", ")}.`,
        supporting_evidence_refs: [],
        contradicting_evidence_refs: [],
      });
    } else {
      results.push({
        id,
        kind: "evidence_recorded",
        status: "VERIFIED",
        reason_code: "RECORDED_EVIDENCE_VERIFIED",
        detail: `Verified source-bound evidence for kind(s): ${requiredKinds.join(", ")}.`,
        supporting_evidence_refs: supporting,
        contradicting_evidence_refs: [],
      });
    }
  }

  const agent = manifest.agent === undefined ? null : sanitizeAssuranceTextV1(manifest.agent, canonicalRoot);
  const endSource = readSource(canonicalRoot);
  if (hasSourceDriftedV1(startSource, endSource)) {
    return {
      schema_version: CLAIM_VERIFY_SCHEMA_VERSION,
      kind: "verify",
      ascout_version: ASCOUT_PACKAGE_VERSION,
      claims_path: safeClaimsRel,
      agent,
      source_identity: sourceIdentity,
      source_drifted: true,
      verdict: "INCOMPLETE",
      exit_code: 3,
      reason_code: "SOURCE_DRIFT",
      reason_text: "Repository state changed while verifying agent claims; results discarded.",
      predicates: [],
      supporting_evidence_refs: [],
      contradicting_evidence_refs: [],
    };
  }

  const supportingRefs = [...new Set(results.flatMap((r) => r.supporting_evidence_refs))];
  const contradictingRefs = [...new Set(results.flatMap((r) => r.contradicting_evidence_refs))];
  const refutedCount = results.filter((r) => r.status === "REFUTED").length;
  const verifiedCount = results.filter((r) => r.status === "VERIFIED").length;
  const incompleteCount = results.filter((r) => r.status === "INCOMPLETE").length;

  let verdict: ClaimVerifyVerdictV1;
  let exitCode: 0 | 1 | 4;
  let reasonCode: string;
  let reasonText: string;

  if (results.length === 0) {
    verdict = "NOT_VERIFIED";
    exitCode = 4;
    reasonCode = "NO_CLAIM_PREDICATES";
    reasonText = "Claims manifest contained zero predicates; nothing verified.";
  } else if (refutedCount > 0 && contradictingRefs.length > 0) {
    verdict = "REFUTED";
    exitCode = 1;
    reasonCode = "CLAIM_CONTRADICTED";
    reasonText = `${refutedCount} of ${results.length} claim predicate(s) refuted by deterministic source-bound evidence.`;
  } else if (verifiedCount === results.length) {
    verdict = "VERIFIED";
    exitCode = 0;
    reasonCode = "ALL_CLAIMS_VERIFIED";
    reasonText = `All ${results.length} claim predicate(s) verified against source-bound evidence.`;
  } else if (verifiedCount > 0) {
    verdict = "PARTIALLY_VERIFIED";
    exitCode = 4;
    reasonCode = "CLAIMS_PARTIALLY_VERIFIED";
    reasonText = `${verifiedCount} of ${results.length} predicate(s) verified; remaining lack sufficient source-bound evidence.`;
  } else if (incompleteCount > 0) {
    verdict = "INCOMPLETE";
    exitCode = 4;
    reasonCode = "CLAIMS_INCOMPLETE";
    reasonText = "Claim verification could not complete cleanly due to stale, tampered, or non-deterministic evidence.";
  } else {
    verdict = "NOT_VERIFIED";
    exitCode = 4;
    reasonCode = "CLAIMS_NOT_VERIFIED";
    reasonText = "No required source-bound evidence was found to verify the claimed predicates.";
  }

  let report: ClaimVerifyReportV1 = {
    schema_version: CLAIM_VERIFY_SCHEMA_VERSION,
    kind: "verify",
    ascout_version: ASCOUT_PACKAGE_VERSION,
    claims_path: safeClaimsRel,
    agent,
    source_identity: sourceIdentity,
    source_drifted: false,
    verdict,
    exit_code: exitCode,
    reason_code: reasonCode,
    reason_text: reasonText,
    predicates: results,
    supporting_evidence_refs: supportingRefs,
    contradicting_evidence_refs: contradictingRefs,
  };

  if (options.record === true) {
    const rec = await recordEvidenceV1(canonicalRoot, {
      kind: "verify",
      verdict: report.verdict,
      exit_code: report.exit_code,
      summary: report.reason_text,
      payload: report,
      source: startEvidenceSource,
    });
    report = { ...report, evidence_id: rec.evidence_id };
  }

  return report;
}

export function renderClaimVerifyTerminalV1(report: ClaimVerifyReportV1): string {
  const lines = [
    `ascout verify: ${report.verdict} (${escapeTerminalText(report.reason_code)})`,
    `  claims: ${escapeTerminalText(report.claims_path)} (${report.predicates.length} predicate(s))`,
    `  source: ${escapeTerminalText(report.source_identity)}`,
    `  detail: ${escapeTerminalText(report.reason_text)}`,
  ];
  for (const p of report.predicates) {
    lines.push(`  - [${p.status}] ${escapeTerminalText(p.id)} (${p.kind}): ${escapeTerminalText(p.detail)}`);
  }
  if (report.evidence_id !== undefined) {
    lines.push(`  evidence: ${escapeTerminalText(report.evidence_id)}`);
  }
  return lines.join("\n");
}
