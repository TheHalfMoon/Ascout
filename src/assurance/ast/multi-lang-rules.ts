import { basename, extname } from "node:path";

export type MultiLangRuleIdV1 =
  | "GO001"
  | "GO002"
  | "GO003"
  | "GO004"
  | "JAVA001"
  | "JAVA002"
  | "JAVA003"
  | "JAVA004"
  | "SQL001"
  | "SQL002"
  | "SQL003"
  | "IAC001"
  | "IAC002"
  | "IAC003"
  | "IAC004";

export interface MultiLangIssueV1 {
  readonly rule_id: MultiLangRuleIdV1;
  readonly severity: "high" | "medium";
  readonly validation_status: "VERIFIED" | "LIKELY";
  readonly line: number;
  readonly message: string;
  readonly remediation: string;
}

const HASH_EXTS = new Set([".yaml", ".yml", ".tf", ".dockerfile"]);

/**
 * Returns true if `filePath` is covered by Ascout's Go, Java, SQL, or IaC/YAML/Dockerfile rule engine.
 */
export function isSupportedMultiLangFileV1(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".go" || ext === ".java" || ext === ".sql" || HASH_EXTS.has(ext)) return true;
  return /^dockerfile(?:\..+)?$/iu.test(basename(filePath));
}

function stripSlashBlockComments(source: string): string {
  const out: string[] = [];
  let inBlock = false;
  let inLine = false;
  let quote: string | null = null;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    const next = source[i + 1] ?? "";
    if (ch === "\n") {
      inLine = false;
      out.push("\n");
      continue;
    }
    if (inBlock) {
      if (ch === "*" && next === "/") {
        inBlock = false;
        out.push("  ");
        i += 1;
      } else {
        out.push(" ");
      }
      continue;
    }
    if (inLine) {
      out.push(" ");
      continue;
    }
    if (quote !== null) {
      out.push(ch);
      if (ch === "\\" && next.length > 0 && quote !== "`") {
        out.push(next);
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      inLine = true;
      out.push("  ");
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlock = true;
      out.push("  ");
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    out.push(ch);
  }
  return out.join("");
}

function stripLineComment(line: string, marker: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < line.length) i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (line.startsWith(marker, i)) return line.slice(0, i);
  }
  return line;
}

function analyzeGo(filePath: string, codeLines: readonly string[], out: MultiLangIssueV1[]): void {
  if (/_test\.go$/iu.test(filePath)) return;
  const loopBraceStack: number[] = [];
  let braceDepth = 0;

  for (let i = 0; i < codeLines.length; i += 1) {
    const lineNo = i + 1;
    const line = codeLines[i]!;
    const trim = line.trim();
    if (trim.length === 0) continue;

    if (/\b(?:Query|QueryRow|Exec)(?:Context)?\s*\([^)]*(?:\+|fmt\.Sprintf\s*\()/u.test(line)) {
      out.push({
        rule_id: "GO001",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Dynamic SQL concatenation or fmt.Sprintf passed to database query execution.",
        remediation: "Pass parameterized SQL placeholders ($1, ?) and separate query arguments.",
      });
    }
    if (/exec\.Command\s*\(\s*["'](?:sh|bash)["']\s*,\s*["']-c["']\s*,\s*(?!["'])/u.test(line)) {
      out.push({
        rule_id: "GO002",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Shell invocation exec.Command(\"sh\", \"-c\", ...) with non-literal argument risks command injection.",
        remediation: "Invoke the target executable directly with exec.Command(bin, arg1, arg2) without a shell.",
      });
    }
    if (/^\s*_\s*=\s*.*\.\s*(?:Close|Write|Exec|Remove|Chmod|Setenv)\s*\(/u.test(line)) {
      out.push({
        rule_id: "GO003",
        severity: "medium",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Error return value explicitly discarded on critical Go I/O or execution call.",
        remediation: "Check and handle the returned error explicitly instead of assigning it to '_'.",
      });
    }

    if (/^\s*for\b.*\{/u.test(trim)) {
      loopBraceStack.push(braceDepth);
    }
    if (loopBraceStack.length > 0 && /^\s*defer\s+/u.test(trim)) {
      out.push({
        rule_id: "GO004",
        severity: "medium",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "'defer' inside a Go 'for' loop defers cleanup until function exit, risking resource exhaustion.",
        remediation: "Extract the loop body into a helper function or close resources explicitly at each iteration.",
      });
    }

    for (const ch of line) {
      if (ch === "{") braceDepth += 1;
      else if (ch === "}") {
        braceDepth = Math.max(0, braceDepth - 1);
        if (loopBraceStack.length > 0 && braceDepth <= loopBraceStack[loopBraceStack.length - 1]!) {
          loopBraceStack.pop();
        }
      }
    }
  }
}

function analyzeJava(filePath: string, codeLines: readonly string[], out: MultiLangIssueV1[]): void {
  if (/Test\.java$/iu.test(filePath)) return;
  for (let i = 0; i < codeLines.length; i += 1) {
    const lineNo = i + 1;
    const line = codeLines[i]!;
    const trim = line.trim();
    if (trim.length === 0) continue;

    if (/\.\s*(?:executeQuery|executeUpdate|execute)\s*\([^)]*\+/u.test(line)) {
      out.push({
        rule_id: "JAVA001",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "SQL string concatenation inside Statement execution risks SQL injection.",
        remediation: "Use PreparedStatement with '?' bind parameters.",
      });
    }
    if (/Runtime\.getRuntime\s*\(\s*\)\s*\.exec\s*\(\s*(?!["'])/u.test(line)) {
      out.push({
        rule_id: "JAVA002",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Dynamic argument passed to Runtime.getRuntime().exec() risks command injection.",
        remediation: "Use ProcessBuilder with a fixed command list and strictly validated arguments.",
      });
    }
    const nextTrim = codeLines[i + 1]?.trim() ?? "";
    if (/catch\s*\([^)]+\)\s*\{\s*\}/u.test(trim) || (/catch\s*\([^)]+\)\s*\{\s*$/u.test(trim) && nextTrim === "}")) {
      out.push({
        rule_id: "JAVA003",
        severity: "medium",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Empty catch block silently swallows Java exception.",
        remediation: "Log the exception cleanly or wrap and rethrow it.",
      });
    }
    if (/(?:\b[A-Za-z_]\w*\s*(?:==|!=)\s*"[^"]*"|"[^"]*"\s*(?:==|!=)\s*\b[A-Za-z_]\w*)/u.test(line)) {
      out.push({
        rule_id: "JAVA004",
        severity: "medium",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Java string reference compared with '==' or '!=' instead of .equals().",
        remediation: "Use Objects.equals(a, b) or literal.equals(value).",
      });
    }
  }
}

function analyzeSql(source: string, out: MultiLangIssueV1[]): void {
  const commentFree = stripSlashBlockComments(source)
    .split("\n")
    .map((l) => stripLineComment(l, "--"))
    .join("\n");
  const lines = commentFree.replace(/'(?:''|[^'])*'/gu, (m) => m.replace(/;/gu, " ")).split("\n");

  let stmtBuf = "";
  let stmtLine = 1;
  const flushStmt = (): void => {
    const clean = stmtBuf.trim();
    stmtBuf = "";
    if (clean.length === 0) return;

    if (/\b(?:DELETE\s+FROM|UPDATE\s+[\w."`]+\s+SET)\b/iu.test(clean) && !/\bWHERE\b/iu.test(clean)) {
      out.push({
        rule_id: "SQL001",
        severity: "high",
        validation_status: "VERIFIED",
        line: stmtLine,
        message: "Unbounded DELETE or UPDATE statement without a WHERE clause.",
        remediation: "Add an explicit WHERE predicate or limit scope intentionally.",
      });
    }
    if (/\bDROP\s+TABLE\b(?!\s+IF\s+EXISTS\b)|\bTRUNCATE\s+TABLE\b/iu.test(clean)) {
      out.push({
        rule_id: "SQL002",
        severity: "medium",
        validation_status: "LIKELY",
        line: stmtLine,
        message: "Destructive unguarded DROP TABLE or TRUNCATE TABLE in SQL script.",
        remediation: "Guard migrations cleanly (DROP TABLE IF EXISTS) and confirm destructive intent.",
      });
    }
    if (/\bGRANT\s+ALL\b.*\bTO\s+(?:PUBLIC\b|['"]?%['"]?(?![\w%]))/iu.test(clean)) {
      out.push({
        rule_id: "SQL003",
        severity: "high",
        validation_status: "VERIFIED",
        line: stmtLine,
        message: "Over-broad GRANT ALL privilege assigned to PUBLIC or wildcard host.",
        remediation: "Grant least-privilege permissions only to specific database roles.",
      });
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    if (stmtBuf.trim().length === 0 && raw.trim().length > 0) stmtLine = i + 1;
    const parts = raw.split(";");
    stmtBuf += ` ${parts[0]!}`;
    for (let p = 1; p < parts.length; p += 1) {
      flushStmt();
      stmtLine = i + 1;
      stmtBuf = parts[p]!;
    }
  }
  flushStmt();
}

function analyzeIac(filePath: string, source: string, out: MultiLangIssueV1[]): void {
  const isDockerfile =
    extname(filePath).toLowerCase() === ".dockerfile" || /^dockerfile(?:\..+)?$/iu.test(basename(filePath));
  const lines = source.split("\n").map((l) => stripLineComment(l, "#"));
  let runBlockIndent = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const line = lines[i]!;
    const trim = line.trim();
    if (trim.length === 0) continue;

    if (/\b(?:privileged|hostNetwork|hostPID|allowPrivilegeEscalation)\s*:\s*true\b/iu.test(trim)) {
      out.push({
        rule_id: "IAC001",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Container or host privilege escalation enabled in IaC manifest.",
        remediation: "Set privileged/hostNetwork/hostPID/allowPrivilegeEscalation to false.",
      });
    }
    if (
      /0\.0\.0\.0\/0/u.test(trim) ||
      /(?:^|\s)(?:Action|actions)\s*[:=]\s*(?:\[\s*)?["']\*["']/iu.test(trim)
    ) {
      out.push({
        rule_id: "IAC002",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Overly permissive 0.0.0.0/0 CIDR ingress or wildcard '*' IAM action.",
        remediation: "Restrict CIDR ranges and specify explicit least-privilege IAM actions.",
      });
    }
    if (
      isDockerfile &&
      (/\bFROM\s+[^\s:@]+:latest\b/iu.test(trim) ||
        /\bUSER\s+root\b/iu.test(trim) ||
        /\b(?:curl|wget)\b[^|]*\|\s*(?:sh|bash)\b/iu.test(trim))
    ) {
      out.push({
        rule_id: "IAC003",
        severity: "high",
        validation_status: "VERIFIED",
        line: lineNo,
        message: "Unsafe Dockerfile instruction (:latest mutable tag, USER root, or piped remote shell).",
        remediation: "Pin immutable image digests (@sha256:...), run as a non-root USER, and verify downloads explicitly.",
      });
    }

    if (!isDockerfile) {
      const indent = line.search(/\S/u);
      if (runBlockIndent >= 0 && indent <= runBlockIndent) {
        runBlockIndent = -1;
      }
      if (/^uses:\s*[\w./-]+@(?:main|master)\b/iu.test(trim.replace(/^-\s+/u, ""))) {
        out.push({
          rule_id: "IAC004",
          severity: "high",
          validation_status: "VERIFIED",
          line: lineNo,
          message: "GitHub Action pinned to mutable branch ref (@main or @master) instead of full commit SHA.",
          remediation: "Pin external GitHub Actions strictly to a full 40-character commit SHA.",
        });
      }
      const runLine = /^(?:-\s+)?run:\s*(.*)$/u.exec(trim);
      if (runLine !== null) {
        const inlineCmd = runLine[1]!;
        if (/^[|>][+-]?$/u.test(inlineCmd)) {
          runBlockIndent = line.indexOf("run:");
        } else if (/\$\{\{\s*github\.event\./u.test(inlineCmd)) {
          out.push({
            rule_id: "IAC004",
            severity: "high",
            validation_status: "VERIFIED",
            line: lineNo,
            message: "Untrusted github.event context interpolated directly in GitHub Actions 'run:' script.",
            remediation: "Bind the expression through an intermediate env variable instead of inline template expansion.",
          });
        }
      } else if (runBlockIndent >= 0 && /\$\{\{\s*github\.event\./u.test(trim)) {
        out.push({
          rule_id: "IAC004",
          severity: "high",
          validation_status: "VERIFIED",
          line: lineNo,
          message: "Untrusted github.event context interpolated directly inside GitHub Actions 'run:' block.",
          remediation: "Pass untrusted event inputs via step env variables and double-quote them cleanly.",
        });
      }
    }
  }
}

/**
 * Analyzes Go, Java, SQL, Terraform, YAML, and Dockerfile files for deterministic security
 * and reliability defects on changed lines.
 */
export function findMultiLangIssuesV1(filePath: string, source: string): readonly MultiLangIssueV1[] {
  if (!isSupportedMultiLangFileV1(filePath)) return [];
  const ext = extname(filePath).toLowerCase();
  const out: MultiLangIssueV1[] = [];
  if (ext === ".go") {
    analyzeGo(filePath, stripSlashBlockComments(source).split("\n"), out);
  } else if (ext === ".java") {
    analyzeJava(filePath, stripSlashBlockComments(source).split("\n"), out);
  } else if (ext === ".sql") {
    analyzeSql(source, out);
  } else {
    analyzeIac(filePath, source, out);
  }
  return out;
}
