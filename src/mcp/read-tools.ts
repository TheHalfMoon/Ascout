import { lstatSync, opendirSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, isAbsolute, sep } from "node:path";

import { sanitizeAssuranceErrorV1, CLAIM_PREDICATE_KINDS } from "../assurance/verify/claim-verifier.js";
import {
  auditLocalSpdxLicensesV1,
  collectLockfilePackagesForFileV1,
  generateCycloneDxSbomV1,
  matchOfflineOsvAdvisoriesV1,
  type CycloneDxSbomV1,
  type OfflineOsvMatchV1,
  type SpdxLicenseAuditV1,
} from "../assurance/security/supply-chain.js";
import { composeSourceState } from "../check.js";
import { type CommandResultV1 } from "../command-functions.js";
import { canonicalRepositoryRoot } from "../discovery.js";
import { AGENT_INTEGRATION_TARGETS } from "../integrations/scaffold.js";
import {
  listEvidenceManifestsV1,
  verifyEvidenceV1,
  type EvidenceManifestV1,
} from "../evidence/manifest.js";
import { ASCOUT_PACKAGE_VERSION } from "../version.js";
import { DEFAULT_POLICY_PATH } from "../github/policy.js";
import { loadPrPolicyV1 } from "../github/publish.js";
import { refuseUnsupportedRepository } from "../git.js";
import {
  evaluateReleaseReadinessV1,
  type ReleaseReadinessReportV1,
} from "../quality/release-command.js";
import { validateReceiptJsonSchema } from "../receipt/json.js";
import { validateReceiptSemantics, type ReceiptV1, type SourceStateV1 } from "../receipt/model.js";
import { parseManifest } from "../run.js";

/**
 * Read-only MCP tools (`ascout_policy`, `ascout_last_check`, `ascout_evidence`, `ascout_release`).
 * They run no repository code (only the hardened Git that ascout_review already uses), write
 * nothing, take no arguments, and their assurance is always NONE: they describe configuration,
 * stored CAS evidence, and records, never re-executing verification.
 */

const NO_ANSWER = "the publisher reads the team policy from the default branch, not this working tree";

export interface PolicyToolReportV1 {
  readonly schema_version: 1;
  readonly kind: "policy";
  readonly state: "default" | "file" | "invalid";
  readonly required_checks: readonly string[];
  readonly reason: string | null;
  readonly scope: typeof NO_ANSWER;
}

function isInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && !rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel);
}

/** `ascout_policy`: the team policy as it stands in this working tree, read by the publisher's loader. */
export function computePolicyToolV1(root: string): CommandResultV1<PolicyToolReportV1> {
  const invalid = (reason: string): CommandResultV1<PolicyToolReportV1> => ({
    kind: "report",
    exit_code: 0,
    report: Object.freeze({ schema_version: 1, kind: "policy", state: "invalid", required_checks: Object.freeze([]), reason, scope: NO_ANSWER }),
  });
  try {
    if (lstatSync(join(root, ".github")).isSymbolicLink()) return invalid("the .github folder is a symbolic link");
  } catch {
    // No .github folder: the loader below reports the default policy.
  }
  const path = join(root, DEFAULT_POLICY_PATH);
  let exists = true;
  try {
    lstatSync(path);
  } catch {
    exists = false;
  }
  if (exists) {
    try {
      if (!isInside(realpathSync.native(root), realpathSync.native(path))) return invalid("the policy file resolves outside the repository");
    } catch {
      return invalid("the policy file could not be resolved");
    }
  }
  const loaded = loadPrPolicyV1(path);
  if (!loaded.ok) return invalid(loaded.reason);
  return {
    kind: "report",
    exit_code: 0,
    report: Object.freeze({
      schema_version: 1,
      kind: "policy",
      state: loaded.policy.source,
      required_checks: Object.freeze([...loaded.policy.required_checks]),
      reason: null,
      scope: NO_ANSWER,
    }),
  };
}

export const RUN_ID_PATTERN = /^[0-9]{15}-[0-9a-f]{12}$/u;
export const MAX_RUN_ENTRIES = 10_000;
const MAX_RECEIPT_BYTES = 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;

const RECORD_CAVEAT = "a record on disk, not re-verified; anyone with write access to the repository could have written it";
const DIGEST_SCOPE = "the tree digest covers tracked and non-ignored untracked files, excluding .ascout; changes to ignored files are not seen";

export type RecordedStateMatchV1 = true | false | "unknown";

export interface LastCheckToolReportV1 {
  readonly schema_version: 1;
  readonly kind: "last_check";
  readonly state: "none" | "found" | "invalid" | "refused";
  /** Set when state is found or invalid; always matches RUN_ID_PATTERN. */
  readonly run_id: string | null;
  /** Set when state is invalid: which check failed, and how many issues; never receipt text. */
  readonly invalid_layer: "json" | "schema" | "semantics" | "binding" | "file" | null;
  readonly invalid_issue_count: number | null;
  /** Set when state is refused or none: a fixed reason. */
  readonly reason: string | null;
  readonly recorded_exit_code: number | null;
  readonly recorded_completeness: string | null;
  readonly recorded_task_counts: Readonly<Record<string, number>> | null;
  readonly recorded_finding_count: number | null;
  readonly recorded_state_matches_now: RecordedStateMatchV1 | null;
  readonly recorded_state_reason: string | null;
  readonly caveats: readonly string[];
}

function lastCheck(fields: Partial<LastCheckToolReportV1> & Pick<LastCheckToolReportV1, "state">): CommandResultV1<LastCheckToolReportV1> {
  return {
    kind: "report",
    exit_code: 0,
    report: Object.freeze({
      schema_version: 1,
      kind: "last_check",
      run_id: null,
      invalid_layer: null,
      invalid_issue_count: null,
      reason: null,
      recorded_exit_code: null,
      recorded_completeness: null,
      recorded_task_counts: null,
      recorded_finding_count: null,
      recorded_state_matches_now: null,
      recorded_state_reason: null,
      caveats: Object.freeze([RECORD_CAVEAT, DIGEST_SCOPE]),
      ...fields,
    }),
  };
}

/**
 * A regular file (never a link) no larger than maxBytes whose real path stays inside root, or null.
 * The containment check also catches a folder on the way being swapped for a link mid-read.
 */
export function readContainedRegularFileV1(root: string, path: string, maxBytes: number): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    if (!isInside(realpathSync.native(root), realpathSync.native(path))) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function isRealDirectory(path: string): boolean | null {
  try {
    const stat = lstatSync(path);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return null;
  }
}

/** Completed by the CLI's own manifest rules, for this run id, with no .active marker. */
function isCompletedRun(root: string, runPath: string, runId: string): boolean {
  const text = readContainedRegularFileV1(root, join(runPath, "manifest.json"), MAX_MANIFEST_BYTES);
  const manifest = text === null ? null : parseManifest(text);
  if (manifest === null || manifest.state !== "completed" || manifest.run_id !== runId) return false;
  try {
    lstatSync(join(runPath, ".active"));
    return false;
  } catch {
    return true;
  }
}

function sameState(a: SourceStateV1, b: SourceStateV1): boolean {
  return a.repository_id === b.repository_id && a.head_sha === b.head_sha && a.tree_digest === b.tree_digest;
}

/**
 * Whether a receipt's recorded source state equals the working tree now. True only for a stable run
 * whose recorded start and end are equal and equal to now; unknown when now can't be read.
 */
export function recordedStateMatchesNowV1(
  receipt: Pick<ReceiptV1, "stability" | "source">,
  now: () => SourceStateV1,
): { readonly matches: RecordedStateMatchV1; readonly why: string } {
  const { start, end } = receipt.source;
  if (receipt.stability !== "stable" || end === null || !sameState(start, end)) {
    return { matches: false, why: "the recorded run was not stable, or its start and end states differ" };
  }
  try {
    const matches = sameState(end, now());
    return { matches, why: matches ? "the recorded state equals the working tree now" : "the working tree has changed since the recorded run" };
  } catch {
    return { matches: "unknown", why: "the current state could not be read with hardened Git" };
  }
}

/** `ascout_last_check`: what the newest completed check run recorded, never verified. */
export function computeLastCheckToolV1(root: string, now: () => SourceStateV1 = () => composeSourceState(root)): CommandResultV1<LastCheckToolReportV1> {
  const ascout = isRealDirectory(join(root, ".ascout"));
  const runs = isRealDirectory(join(root, ".ascout", "runs"));
  if (ascout === null || runs === null) return lastCheck({ state: "none", reason: "no check has been recorded here" });
  if (!ascout || !runs) return lastCheck({ state: "refused", reason: "the run directory is not a real directory" });

  // Read at most MAX_RUN_ENTRIES + 1 entries, so a huge directory can't stall the server.
  const names: string[] = [];
  let seen = 0;
  try {
    const dir = opendirSync(join(root, ".ascout", "runs"));
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        seen += 1;
        if (seen > MAX_RUN_ENTRIES) break;
        if (entry.isDirectory() && RUN_ID_PATTERN.test(entry.name)) names.push(entry.name);
      }
    } finally {
      dir.closeSync();
    }
  } catch {
    return lastCheck({ state: "refused", reason: "the run directory could not be read" });
  }
  if (seen > MAX_RUN_ENTRIES) return lastCheck({ state: "refused", reason: "the run directory has too many entries" });
  const runId = names.sort().reverse().find((name) => isCompletedRun(root, join(root, ".ascout", "runs", name), name));
  if (runId === undefined) return lastCheck({ state: "none", reason: "no completed check run has been recorded here" });

  const invalid = (layer: NonNullable<LastCheckToolReportV1["invalid_layer"]>, count: number) =>
    lastCheck({ state: "invalid", run_id: runId, invalid_layer: layer, invalid_issue_count: count });
  const text = readContainedRegularFileV1(root, join(root, ".ascout", "runs", runId, "receipt.json"), MAX_RECEIPT_BYTES);
  if (text === null) return invalid("file", 1);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return invalid("json", 1);
  }
  const schema = validateReceiptJsonSchema(value);
  if (!schema.valid) return invalid("schema", schema.issues.length);
  const receipt = value as ReceiptV1;
  const semantics = validateReceiptSemantics(receipt);
  if (!semantics.valid) return invalid("semantics", semantics.issues.length);
  if (receipt.run.run_id !== runId) return invalid("binding", 1);

  const { matches, why } = recordedStateMatchesNowV1(receipt, now);
  return lastCheck({
    state: "found",
    run_id: runId,
    recorded_exit_code: receipt.summary.exit_code,
    recorded_completeness: receipt.summary.completeness,
    recorded_task_counts: Object.freeze({ ...receipt.summary.task_status_counts }),
    recorded_finding_count: receipt.summary.finding_count,
    recorded_state_matches_now: matches,
    recorded_state_reason: why,
  });
}

export interface EvidenceToolReportV1 {
  readonly schema_version: 1;
  readonly kind: "evidence_summary";
  readonly state: "none" | "found" | "refused";
  readonly reason: string | null;
  readonly integrity_status: "INCOMPLETE" | "CONTENT_INTEGRITY_VERIFIED" | "TAMPERED" | null;
  readonly manifests: readonly EvidenceManifestV1[];
  readonly corrupt_files: readonly string[];
}

function hasBlockedEvidenceDir(root: string): {
  readonly blocked: boolean;
  readonly ascout: boolean | null;
  readonly evDir: boolean | null;
} {
  const ascout = isRealDirectory(join(root, ".ascout"));
  const evDir = isRealDirectory(join(root, ".ascout", "evidence"));
  const objDir = isRealDirectory(join(root, ".ascout", "objects"));
  const shaObjDir = isRealDirectory(join(root, ".ascout", "objects", "sha256"));
  return {
    blocked: ascout === false || evDir === false || objDir === false || shaObjDir === false,
    ascout,
    evDir,
  };
}

/** `ascout_evidence`: read-only ledger of CAS evidence manifests and local SHA-256 integrity. */
export function computeEvidenceToolV1(root: string): CommandResultV1<EvidenceToolReportV1> {
  const evResult = (partial: Omit<EvidenceToolReportV1, "schema_version" | "kind">): CommandResultV1<EvidenceToolReportV1> => ({
    kind: "report",
    exit_code: 0,
    report: Object.freeze({ schema_version: 1, kind: "evidence_summary", ...partial }),
  });
  const dirs = hasBlockedEvidenceDir(root);
  if (dirs.blocked) {
    return evResult({
      state: "refused",
      reason: "the evidence directory is not a real directory",
      integrity_status: null,
      manifests: Object.freeze([]),
      corrupt_files: Object.freeze([]),
    });
  }
  try {
    const canonical = canonicalRepositoryRoot(root);
    refuseUnsupportedRepository(canonical);
    if (dirs.ascout === null || dirs.evDir === null) {
      return evResult({
        state: "none",
        reason: "no evidence has been recorded here",
        integrity_status: null,
        manifests: Object.freeze([]),
        corrupt_files: Object.freeze([]),
      });
    }
    const listed = listEvidenceManifestsV1(canonical);
    const integrity = verifyEvidenceV1(canonical, "all");
    return evResult({
      state: "found",
      reason: null,
      integrity_status: integrity.status,
      manifests: Object.freeze(listed.manifests),
      corrupt_files: Object.freeze(listed.corrupt_files),
    });
  } catch (error) {
    return { kind: "error", exit_code: 2, message: sanitizeAssuranceErrorV1(error, root) };
  }
}

/** `ascout_release`: read-only release readiness evaluation across stored CAS evidence (record=false). */
export async function computeReleaseToolV1(root: string): Promise<CommandResultV1<ReleaseReadinessReportV1>> {
  const dirs = hasBlockedEvidenceDir(root);
  if (dirs.blocked) {
    return { kind: "error", exit_code: 2, message: "the evidence directory is not a real directory" };
  }
  try {
    const report = await evaluateReleaseReadinessV1(root, { record: false });
    return { kind: "report", exit_code: report.exit_code, report };
  } catch (error) {
    return { kind: "error", exit_code: 2, message: sanitizeAssuranceErrorV1(error, root) };
  }
}

const MAX_LOCKFILE_READ_BYTES = 16 * 1024 * 1024;
const LOCKFILE_CANDIDATES = [
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "Cargo.lock",
  "requirements.txt",
] as const;

export interface SbomToolReportV1 {
  readonly schema_version: 1;
  readonly kind: "sbom";
  readonly sbom: CycloneDxSbomV1;
  readonly licenses: SpdxLicenseAuditV1;
  readonly offline_advisories: readonly OfflineOsvMatchV1[];
  readonly offline_advisory_catalog_only: true;
}

/** `ascout_sbom`: read-only CycloneDX 1.5 SBOM, SPDX license summary, and offline OSV matches. */
export function computeSbomToolV1(root: string): CommandResultV1<SbomToolReportV1> {
  try {
    const canonical = canonicalRepositoryRoot(root);
    refuseUnsupportedRepository(canonical);
    const sbom = generateCycloneDxSbomV1(canonical);
    const licenses = auditLocalSpdxLicensesV1(canonical);
    const lockPkgs = LOCKFILE_CANDIDATES.flatMap((name) => {
      const content = readContainedRegularFileV1(canonical, join(canonical, name), MAX_LOCKFILE_READ_BYTES);
      return content === null ? [] : collectLockfilePackagesForFileV1(name, content);
    });
    const offline_advisories = matchOfflineOsvAdvisoriesV1(lockPkgs);
    return {
      kind: "report",
      exit_code: 0,
      report: Object.freeze({
        schema_version: 1,
        kind: "sbom",
        sbom,
        licenses,
        offline_advisories,
        offline_advisory_catalog_only: true as const,
      }),
    };
  } catch (error) {
    return { kind: "error", exit_code: 2, message: sanitizeAssuranceErrorV1(error, root) };
  }
}

export interface CapabilitiesToolReportV1 {
  readonly schema_version: 1;
  readonly kind: "capabilities";
  readonly ascout_version: string;
  readonly mcp_protocol_versions: readonly string[];
  readonly claim_predicate_kinds: readonly string[];
  readonly claim_classifications: readonly string[];
  readonly review_rules: "REV001-REV018";
  readonly security_rules: "SEC001-SEC023";
  readonly provenance_formats: readonly ["dsse", "sigstore-bundle"];
  readonly trust_tiers: readonly string[];
  readonly agent_integrations: readonly string[];
}

/** `ascout_capabilities`: machine-readable summary of supported predicates, rules, provenance, and integrations. */
export function computeCapabilitiesToolV1(
  protocolVersions: readonly string[],
): Extract<CommandResultV1<CapabilitiesToolReportV1>, { readonly kind: "report" }> {
  return {
    kind: "report",
    exit_code: 0,
    report: Object.freeze({
      schema_version: 1,
      kind: "capabilities",
      ascout_version: ASCOUT_PACKAGE_VERSION,
      mcp_protocol_versions: Object.freeze([...protocolVersions]),
      claim_predicate_kinds: CLAIM_PREDICATE_KINDS,
      claim_classifications: Object.freeze([
        "VERIFIED",
        "REFUTED",
        "INSUFFICIENT_EVIDENCE",
        "INVALID_EVIDENCE",
        "STALE_EVIDENCE",
        "UNSUPPORTED_CLAIM",
      ]),
      review_rules: "REV001-REV018",
      security_rules: "SEC001-SEC023",
      provenance_formats: Object.freeze(["dsse", "sigstore-bundle"] as const),
      trust_tiers: Object.freeze([
        "UNSIGNED",
        "INTEGRITY_ONLY_EPHEMERAL_KEY",
        "LOCAL_PINNED_KEY",
        "ORG_TRUSTED_KEY",
        "SIGSTORE_VERIFIED",
      ]),
      agent_integrations: AGENT_INTEGRATION_TARGETS,
    }),
  };
}
