import type { DeterministicReviewFileInputV2 } from "./deterministic-review.js";

export type DiffCategoryV1 =
  | "security_sensitive"
  | "migration"
  | "dependency_update"
  | "ci_config"
  | "feature"
  | "bugfix"
  | "refactor"
  | "test_only"
  | "docs_only";

export type DiffRiskLevelV1 = "critical" | "high" | "medium" | "low";
export type ReviewDepthV1 = "deep" | "standard" | "light";

export interface DiffClassificationResultV1 {
  readonly primary_category: DiffCategoryV1;
  readonly categories: readonly DiffCategoryV1[];
  readonly risk_level: DiffRiskLevelV1;
  readonly risk_reasons: readonly string[];
  readonly recommended_depth: ReviewDepthV1;
}

const SECURITY_PATH_RE =
  /(?:auth|crypto|token|secret|sandbox|security|permission|policy|rbac|\.github\/workflows\/|dockerfile|\.tf$)/iu;
const MIGRATION_PATH_RE = /(?:\.sql$|(?:^|\/)migrations?\/)/iu;
const DEP_PATH_RE =
  /(?:^|\/)(?:package(?:-lock)?\.json|cargo\.(?:toml|lock)|go\.(?:mod|sum)|requirements\.txt|pyproject\.toml|pom\.xml)$/iu;
const CI_CONFIG_PATH_RE = /(?:^|\/)(?:\.github\/|\.gitlab-ci\.ya?ml|makefile)$|\.(?:ya?ml)$/iu;
const TEST_PATH_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?)\/|(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.go|Test\.java)$/iu;
const DOCS_PATH_RE = /\.(?:md|txt)$|(?:^|\/)(?:docs\/|changelog|license)/iu;

const RISK_RANK: Readonly<Record<DiffRiskLevelV1, number>> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
};

const CATEGORY_PRIORITY: Readonly<Record<DiffCategoryV1, number>> = {
  security_sensitive: 0,
  migration: 1,
  dependency_update: 2,
  ci_config: 3,
  feature: 4,
  refactor: 5,
  bugfix: 6,
  test_only: 7,
  docs_only: 8,
};

function elevateRisk(current: DiffRiskLevelV1, candidate: DiffRiskLevelV1): DiffRiskLevelV1 {
  return RISK_RANK[candidate] > RISK_RANK[current] ? candidate : current;
}

/**
 * Classifies a deterministic diff file set into semantic categories, risk tier, reasons, and
 * recommended review depth for context-aware routing.
 */
export function classifyDiffScopeV1(files: readonly DeterministicReviewFileInputV2[]): DiffClassificationResultV1 {
  if (files.length === 0) {
    return {
      primary_category: "docs_only",
      categories: ["docs_only"],
      risk_level: "low",
      risk_reasons: ["No changed files in scope."],
      recommended_depth: "light",
    };
  }

  const sortedFiles = [...files].sort((a, b) =>
    Buffer.compare(Buffer.from(a.path.replace(/\\/gu, "/"), "utf8"), Buffer.from(b.path.replace(/\\/gu, "/"), "utf8")),
  );
  const categorySet = new Set<DiffCategoryV1>();
  const reasons: string[] = [];
  let riskLevel: DiffRiskLevelV1 = "low";
  let allDocs = true;
  let hasCode = false;
  let hasAddedCode = false;
  let hasRenamed = false;

  for (const file of sortedFiles) {
    const p = file.path.replace(/\\/gu, "/");
    const isTest = TEST_PATH_RE.test(p);
    const isDoc = DOCS_PATH_RE.test(p);
    if (!isDoc) allDocs = false;

    if (!isTest && !isDoc) {
      hasCode = true;
      if (SECURITY_PATH_RE.test(p)) {
        categorySet.add("security_sensitive");
        reasons.push(`Security-sensitive surface modified: ${p}`);
        riskLevel = elevateRisk(riskLevel, "high");
      }
      if (MIGRATION_PATH_RE.test(p)) {
        categorySet.add("migration");
        reasons.push(`Database schema/migration touched: ${p}`);
        riskLevel = elevateRisk(riskLevel, "high");
      }
      if (DEP_PATH_RE.test(p)) {
        categorySet.add("dependency_update");
        reasons.push(`Dependency manifest or lockfile changed: ${p}`);
        riskLevel = elevateRisk(riskLevel, "medium");
      }
      if (CI_CONFIG_PATH_RE.test(p)) {
        categorySet.add("ci_config");
        reasons.push(`CI/configuration file changed: ${p}`);
        riskLevel = elevateRisk(riskLevel, "medium");
      }
      if (file.change_kind === "renamed") hasRenamed = true;
      else if (file.change_kind === "added" || file.change_kind === "untracked") hasAddedCode = true;
    }
  }

  if (categorySet.has("security_sensitive") && categorySet.has("migration")) {
    riskLevel = "critical";
  }

  if (allDocs) {
    categorySet.add("docs_only");
    reasons.push("All changed files are documentation or text.");
  } else if (!hasCode) {
    categorySet.add("test_only");
    reasons.push("All changed files belong to test suites or non-code assets.");
  } else if (categorySet.size === 0) {
    if (hasRenamed) {
      categorySet.add("refactor");
      reasons.push("Renamed code files detected without infrastructure or security changes.");
    } else if (hasAddedCode) {
      categorySet.add("feature");
      reasons.push("New source files added.");
    } else {
      categorySet.add("bugfix");
      reasons.push("Existing source files modified.");
    }
    riskLevel = elevateRisk(riskLevel, "medium");
  }

  const orderedCategories = [...categorySet].sort((a, b) => CATEGORY_PRIORITY[a] - CATEGORY_PRIORITY[b]);
  let recommendedDepth: ReviewDepthV1 = "light";
  if (riskLevel === "critical" || riskLevel === "high") recommendedDepth = "deep";
  else if (riskLevel === "medium") recommendedDepth = "standard";

  return {
    primary_category: orderedCategories[0]!,
    categories: orderedCategories,
    risk_level: riskLevel,
    risk_reasons: reasons,
    recommended_depth: recommendedDepth,
  };
}
