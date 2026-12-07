export interface StructuralIssueV1 {
  readonly rule_id: "REV013" | "REV014" | "REV015" | "REV016" | "REV017" | "REV018";
  readonly severity: "high" | "medium";
  readonly validation_status: "VERIFIED" | "LIKELY";
  readonly line: number;
  readonly message: string;
  readonly remediation: string;
}

export interface LineRangeV1 {
  readonly startLine: number;
  readonly endLine: number;
}

const TEST_OR_FIXTURE_PATH_RE =
  /(?:^|\/)(?:tests?|__tests__|fixtures?|mocks?)\/|(?:\.(?:test|spec)\.[cm]?[jt]sx?|_[tT]est\.go)$/iu;

const PROMPT_OVERRIDE_PATTERNS: readonly RegExp[] = [
  new RegExp(["\\bignore", "(?:all\\s+)?previous", "instructions\\b"].join("\\s+"), "iu"),
  new RegExp(["\\bdisregard", "(?:all\\s+)?prior", "(?:rules|instructions)\\b"].join("\\s+"), "iu"),
  new RegExp(["\\bsystem", "prompt", "override\\b"].join("\\s+"), "iu"),
];

const BIDI_CONTROL_CODEPOINTS = new Set([
  0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);

function countLineBraces(line: string): { readonly opens: number; readonly closes: number } {
  let opens = 0;
  let closes = 0;
  for (const ch of line) {
    if (ch === "{") opens += 1;
    else if (ch === "}") closes += 1;
  }
  return { opens, closes };
}

function extractBraceBlock(
  strippedLines: readonly string[],
  startIdx: number,
  maxLookaheadLines = 250,
): { readonly openIdx: number; readonly endIdx: number; readonly body: string } | null {
  let openIdx = -1;
  const limit = Math.min(strippedLines.length, startIdx + 6);
  for (let i = startIdx; i < limit; i += 1) {
    if (strippedLines[i]!.includes("{")) {
      openIdx = i;
      break;
    }
  }
  if (openIdx === -1) return null;
  let depth = 0;
  const bodyChunks: string[] = [];
  const endLimit = Math.min(strippedLines.length, openIdx + maxLookaheadLines);
  for (let i = openIdx; i < endLimit; i += 1) {
    const line = strippedLines[i]!;
    if (i === openIdx) {
      const firstOpen = line.indexOf("{");
      const tail = line.slice(firstOpen + 1);
      const counts = countLineBraces(`{${tail}`);
      depth = counts.opens - counts.closes;
      if (depth <= 0) {
        bodyChunks.push(tail.slice(0, tail.lastIndexOf("}")));
        return { openIdx, endIdx: i, body: bodyChunks.join("\n") };
      }
      bodyChunks.push(tail);
      continue;
    }
    const counts = countLineBraces(line);
    const nextDepth = depth + counts.opens - counts.closes;
    if (nextDepth <= 0) {
      bodyChunks.push(line.slice(0, line.lastIndexOf("}")));
      return { openIdx, endIdx: i, body: bodyChunks.join("\n") };
    }
    depth = nextDepth;
    bodyChunks.push(line);
  }
  return null;
}

/** Identifies inclusive 1-based line ranges covered by Rust `#[cfg(test)]` blocks from stripped Rust source. */
export function extractRustTestLineRangesV1(strippedRust: string): readonly LineRangeV1[] {
  const strippedLines = strippedRust.split("\n");
  const ranges: LineRangeV1[] = [];
  for (let i = 0; i < strippedLines.length; i += 1) {
    if (!/#\s*\[\s*cfg\s*\(\s*test\s*\)\s*\]/u.test(strippedLines[i]!)) continue;
    const block = extractBraceBlock(strippedLines, i, 2000);
    if (block !== null) {
      ranges.push({ startLine: i + 1, endLine: block.endIdx + 1 });
      i = block.endIdx;
    }
  }
  return ranges;
}

/** Returns true if a 1-based line lies inside any extracted line range. */
export function isLineInRangesV1(line: number, ranges: readonly LineRangeV1[]): boolean {
  return ranges.some((r) => line >= r.startLine && line <= r.endLine);
}

/** Extracts JS/TS test quality and skipped/focused issues (REV013 / REV014). */
export function findJsTsTestIssuesV1(source: string, strippedJs: string): readonly StructuralIssueV1[] {
  const strippedLines = strippedJs.split("\n");
  const issues: StructuralIssueV1[] = [];

  for (let i = 0; i < strippedLines.length; i += 1) {
    const lineNo = i + 1;
    const code = strippedLines[i]!;

    if (/(?<![.\w$])(?:(?:it|test|describe)\.(?:skip|only|todo|fixme)|xit|xtest|fit)\s*\(/u.test(code)) {
      issues.push({
        rule_id: "REV014",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Skipped, focused, or todo test marker introduced in changed code.",
        remediation: "Execute the test unconditionally without skip/only/todo markers.",
      });
    }

    if (/(?<![.\w$])expect\s*\(\s*(true|false|\d+)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/u.test(code) ||
      /(?<![.\w$])expect\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\.\s*(?:toBe|toEqual|toStrictEqual)\s*\(\s*\1\s*\)/u.test(code)) {
      issues.push({
        rule_id: "REV013",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Tautological test assertion compares identical values or constants.",
        remediation: "Assert against expected observable output computed by the unit under test.",
      });
    }

    if (!/(?<![.\w$])(?:it|test)\s*\(/u.test(code) || !code.includes("=>") && !code.includes("function")) {
      continue;
    }
    const block = extractBraceBlock(strippedLines, i);
    if (block === null) continue;

    const trimmedBody = block.body.replace(/[\s;]/gu, "");
    if (trimmedBody.length === 0) {
      issues.push({
        rule_id: "REV013",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Empty test case body performs no verification.",
        remediation: "Implement real assertions exercising the target behavior or remove the empty test.",
      });
      continue;
    }

    if (/\bcatch\s*(?:\([^)]*\)\s*)?\{\s*\}/u.test(block.body)) {
      issues.push({
        rule_id: "REV013",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Test body contains an empty catch block that swallows failures.",
        remediation: "Allow unexpected exceptions to fail the test or assert on explicit error expectations.",
      });
    }

    const hasAssertion = /\b(?:expect|assert|should|rejects|resolves)\b/u.test(block.body);
    if (!hasAssertion) {
      issues.push({
        rule_id: "REV013",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Test case executes without any assertion primitive (assertionless test).",
        remediation: "Add explicit assertions verifying the returned outputs or side effects.",
      });
    }
  }
  return issues;
}

/** Extracts Python test quality and skipped-test issues (REV013 / REV014). */
export function findPythonTestIssuesV1(strippedPython: string): readonly StructuralIssueV1[] {
  const codeLines = strippedPython.split("\n");
  const issues: StructuralIssueV1[] = [];

  for (let i = 0; i < codeLines.length; i += 1) {
    const lineNo = i + 1;
    const rawLine = codeLines[i]!;
    const trimmed = rawLine.trim();

    if (/@(?:pytest\.mark\.(?:skip|skipif|xfail)|unittest\.skip)/u.test(trimmed) || /\bpytest\.skip\s*\(/u.test(trimmed)) {
      issues.push({
        rule_id: "REV014",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Skipped or expected-failure Python test marker introduced.",
        remediation: "Run the Python test deterministically without skip markers.",
      });
    }
    if (/^assert\s+(?:True|1\s*==\s*1)\b/u.test(trimmed)) {
      issues.push({
        rule_id: "REV013",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Tautological Python assertion proves nothing about program behavior.",
        remediation: "Assert real outputs, state changes, or raised exceptions.",
      });
    }

    const defMatch = /^(\s*)def\s+test_[A-Za-z0-9_]*\s*\(/u.exec(rawLine);
    if (defMatch === null) continue;
    const baseIndent = defMatch[1]!.length;
    let bodyStart = i + 1;
    if (!rawLine.trimEnd().endsWith(":")) {
      while (bodyStart < codeLines.length && !codeLines[bodyStart - 1]!.trimEnd().endsWith(":")) {
        bodyStart += 1;
      }
    }
    const bodyLines: string[] = [];
    for (let j = bodyStart; j < codeLines.length; j += 1) {
      const next = codeLines[j]!;
      if (next.trim().length === 0) continue;
      const indentMatch = /^(\s*)/u.exec(next)!;
      if (indentMatch[1]!.length <= baseIndent) break;
      bodyLines.push(next.trim());
    }
    const meaningful = bodyLines.filter((l) => l !== "pass" && l !== "...");
    if (meaningful.length === 0) {
      issues.push({
        rule_id: "REV013",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Python test function has an empty/pass-only body.",
        remediation: "Implement test execution and explicit assertions.",
      });
    } else if (!meaningful.some((l) => /\bassert\b|pytest\.raises|assertEqual|assertTrue|assertFalse|assertRaises/u.test(l))) {
      issues.push({
        rule_id: "REV013",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Python test function executes without assertions.",
        remediation: "Add explicit assert or pytest.raises assertions.",
      });
    }
  }
  return issues;
}

/** Extracts Rust test quality and #[ignore] issues (REV013 / REV014). */
export function findRustTestIssuesV1(strippedRust: string): readonly StructuralIssueV1[] {
  const codeLines = strippedRust.split("\n");
  const issues: StructuralIssueV1[] = [];

  for (let i = 0; i < codeLines.length; i += 1) {
    const lineNo = i + 1;
    const trimmed = codeLines[i]!.trim();

    if (/^#\s*\[\s*ignore\b/u.test(trimmed)) {
      issues.push({
        rule_id: "REV014",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Ignored Rust test attribute #[ignore] introduced.",
        remediation: "Remove #[ignore] so cargo test executes the test unconditionally.",
      });
    }
    if (/\bassert!\s*\(\s*true\s*\)/u.test(trimmed) || /\bassert_eq!\s*\(\s*([A-Za-z_]\w*)\s*,\s*\1\s*\)/u.test(trimmed)) {
      issues.push({
        rule_id: "REV013",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Tautological Rust assertion proves nothing.",
        remediation: "Assert expected outputs computed by the module under test.",
      });
    }

    if (!/^#\s*\[\s*(?:tokio::)?test\b/u.test(trimmed)) continue;
    const adjacentAttrs = [codeLines[i - 1] ?? "", trimmed, codeLines[i + 1] ?? ""].join("\n");
    const block = extractBraceBlock(codeLines, i);
    if (block === null) continue;
    const bodyTrimmed = block.body.replace(/[\s;]/gu, "");
    if (bodyTrimmed.length === 0) {
      issues.push({
        rule_id: "REV013",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Rust #[test] function body is empty.",
        remediation: "Implement assertions inside the #[test] function.",
      });
    } else if (!/\b(?:assert|assert_eq|assert_ne|panic)!/u.test(block.body) && !/\bshould_panic\b/u.test(adjacentAttrs)) {
      issues.push({
        rule_id: "REV013",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Rust #[test] function executes without assertions.",
        remediation: "Add assert!/assert_eq! or #[should_panic] expectations.",
      });
    }
  }
  return issues;
}

/** Detects unfinished stubs, placeholder errors, and test-mock imports in production files (REV015). */
export function findProductionStubIssuesV1(
  lang: "js_ts" | "python" | "rust",
  relPath: string,
  rawLines: readonly string[],
  strippedLines: readonly string[],
  rustTestRanges: readonly LineRangeV1[] = [],
): readonly StructuralIssueV1[] {
  if (TEST_OR_FIXTURE_PATH_RE.test(relPath)) return [];
  const issues: StructuralIssueV1[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNo = i + 1;
    if (lang === "rust" && isLineInRangesV1(lineNo, rustTestRanges)) continue;
    const raw = rawLines[i]!;
    const code = strippedLines[i]!;
    const prevRaw = rawLines[i - 1] ?? "";
    const prev2Raw = rawLines[i - 2] ?? "";
    const hasStubComment =
      /\b(?:TODO|FIXME|STUB|MOCK)\b/u.test(raw) ||
      /\b(?:TODO|FIXME|STUB|MOCK)\b/u.test(prevRaw) ||
      /\b(?:TODO|FIXME|STUB|MOCK)\b/u.test(prev2Raw);

    if (lang === "rust" && /\b(?:todo|unimplemented)!\s*\(/u.test(code)) {
      issues.push({
        rule_id: "REV015",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Unimplemented Rust macro (todo! / unimplemented!) left in production code.",
        remediation: "Complete the production implementation before claiming completion.",
      });
    } else if (lang === "python") {
      if (/\braise\s+NotImplementedError\b/u.test(code) || (hasStubComment && /^(?:pass|\.\.\.)\s*$/u.test(code.trim()))) {
        issues.push({
          rule_id: "REV015",
          severity: "high",
          validation_status: /\braise\s+NotImplementedError\b/u.test(code) ? "VERIFIED" : "LIKELY",
          line: lineNo,
          message: "Placeholder stub (NotImplementedError or pass stub) found in production Python code.",
          remediation: "Replace the placeholder with a real implementation.",
        });
      }
    } else if (lang === "js_ts") {
      if (
        /\bfrom\s+["'](?:vitest|sinon|@jest\/globals)["']/u.test(raw) ||
        (/\bthrow\s+new\s+Error\s*\(/u.test(code) && /\b(?:not\s+implemented|unimplemented|stub|todo)\b/iu.test(raw))
      ) {
        issues.push({
          rule_id: "REV015",
          severity: "high",
          validation_status: "VERIFIED",
          line: lineNo,
          message: "Placeholder error or test-mocking dependency imported into production code.",
          remediation: "Implement real production behavior and keep mocking libraries strictly in tests.",
        });
      } else if (hasStubComment && /\breturn\s+(?:null|false|true|\{\}|\[\])\s*;/u.test(code)) {
        issues.push({
          rule_id: "REV015",
          severity: "medium",
          validation_status: "LIKELY",
          line: lineNo,
          message: "Hardcoded stub return value annotated with TODO/FIXME/STUB/MOCK.",
          remediation: "Replace temporary stub return with real logic.",
        });
      }
    }
  }
  return issues;
}

const GATE_SUPPRESSION_RE = new RegExp(
  [
    "@ts-(?:ig" + "nore|no" + "check)\\b",
    "es" + "lint-dis" + "able",
    "#\\s*(?:no" + "qa|type:\\s*ig" + "nore|no" + "sec)\\b",
    "#\\s*\\[\\s*allow\\s*\\(\\s*(?:warnings|clippy::all)\\s*\\)\\s*\\]",
  ].join("|"),
  "u",
);

/** Detects suppressed lint/type/security gates introduced in diffs (REV016). */
export function findGateSuppressionIssuesV1(
  relPath: string,
  rawLines: readonly string[],
): readonly StructuralIssueV1[] {
  if (TEST_OR_FIXTURE_PATH_RE.test(relPath)) return [];
  const lower = relPath.toLowerCase();
  const isWorkflowOrShell = lower.startsWith(".github/workflows/") || lower.endsWith(".sh");
  const isTsConfig = lower === "tsconfig.json" || lower.endsWith("/tsconfig.json");
  const issues: StructuralIssueV1[] = [];

  for (let i = 0; i < rawLines.length; i += 1) {
    const lineNo = i + 1;
    const raw = rawLines[i]!;

    if (GATE_SUPPRESSION_RE.test(raw)) {
      issues.push({
        rule_id: "REV016",
        severity: "medium",
        validation_status: "LIKELY",
        line: lineNo,
        message: "Typecheck, lint, or security rule suppression directive introduced.",
        remediation: "Resolve the underlying issue cleanly instead of adding suppression directives.",
      });
    }
    if (isWorkflowOrShell && (/\bcontinue-on-error\s*:\s*true\b/u.test(raw) || /\|\|\s*true\s*(?:$|[;#])/u.test(raw) || /--(?:no-verify|passWithNoTests)\b/u.test(raw))) {
      issues.push({
        rule_id: "REV016",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "CI or shell verification gate weakened with failure suppression.",
        remediation: "Fail closed on check/test failures rather than ignoring errors.",
      });
    }
    if (isTsConfig && /"strict"\s*:\s*false\b/u.test(raw)) {
      issues.push({
        rule_id: "REV016",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "TypeScript strict compiler checking disabled in tsconfig.",
        remediation: "Keep TypeScript strict mode enabled.",
      });
    }
  }
  return issues;
}

/** Flags hardcoded benchmark metrics when no timing primitive is invoked in a benchmark file (REV017). */
export function findHardcodedBenchmarkIssuesV1(
  relPath: string,
  rawLines: readonly string[],
  stripped: string,
): readonly StructuralIssueV1[] {
  if (!/(?:^|\/)bench(?:mark)?s?\//iu.test(relPath) && !/\.bench\.[cm]?[jt]sx?$/iu.test(relPath)) {
    return [];
  }
  if (/\b(?:performance\.now|hrtime(?:\.bigint)?|Date\.now|perf_counter|monotonic|Instant::now|Benchmark|bench)\b/u.test(stripped)) {
    return [];
  }
  const issues: StructuralIssueV1[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    if (/\b(?:duration_ms|latency_ms|ops_per_sec|throughput|p99_ms)\s*:\s*\d+/u.test(rawLines[i]!)) {
      issues.push({
        rule_id: "REV017",
        severity: "medium",
        validation_status: "LIKELY",
        line: i + 1,
        message: "Benchmark file reports numeric metrics without invoking a real timer primitive.",
        remediation: "Measure execution dynamically using performance.now(), hrtime.bigint(), or Instant::now().",
      });
    }
  }
  return issues;
}

/** Detects hidden Unicode BiDi Trojan Source controls and explicit prompt-injection override directives. */
export function findHiddenBidiAndPromptInjectionIssuesV1(
  rawLines: readonly string[],
): readonly StructuralIssueV1[] {
  const issues: StructuralIssueV1[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i]!;
    let hasBidi = false;
    for (let j = 0; j < line.length; j += 1) {
      if (BIDI_CONTROL_CODEPOINTS.has(line.charCodeAt(j))) {
        hasBidi = true;
        break;
      }
    }
    if (hasBidi) {
      issues.push({
        rule_id: "REV018",
        severity: "high",
        validation_status: "VERIFIED",
        line: i + 1,
        message: "Hidden Unicode bidirectional control character (Trojan Source class) detected.",
        remediation: "Remove all invisible bidirectional formatting control characters from source text.",
      });
      continue;
    }
    if (
      !/\bkind\s*:\s*["'](?:AUTHORITY_OVERRIDE|ROLE_REASSIGNMENT|TOOL_EFFECT_CLAIM)["']/u.test(line) &&
      !/stays a raw observation/u.test(line) &&
      PROMPT_OVERRIDE_PATTERNS.some((re) => re.test(line))
    ) {
      issues.push({
        rule_id: "REV018",
        severity: "high",
        validation_status: "VERIFIED",
        line: i + 1,
        message: "Prompt-injection override directive detected in repository content.",
        remediation: "Remove adversarial instruction override strings from source/comments/configs.",
      });
    }
  }
  return issues;
}
