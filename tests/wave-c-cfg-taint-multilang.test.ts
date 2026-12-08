import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { analyzeCfgAndTaintV1 } from "../src/assurance/ast/cfg-taint.js";
import { findMultiLangIssuesV1, isSupportedMultiLangFileV1 } from "../src/assurance/ast/multi-lang-rules.js";
import { classifyDiffScopeV1 } from "../src/assurance/review/diff-classifier.js";
import {
  runDeterministicReviewV2,
  stripJsCommentsAndStringsV2,
  stripPythonCommentsAndStringsV2,
} from "../src/assurance/review/deterministic-review.js";
import { collectDeterministicReviewScopeV2 } from "../src/assurance/review/git-review-scope.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe("Wave C: Deterministic CFG, Source->Sanitizer->Sink Taint, Multi-Lang Rules & Diff Classifier", () => {
  it("tracks intra-procedural taint flows with full step traces, clears sanitizers, and avoids parameterized SQL false positives", () => {
    expect(analyzeCfgAndTaintV1("notes.md", "anything", "anything")).toEqual({
      taint_flows: [],
      cfg_defects: [],
    });

    const badJs = [
      "function handleSql(req, res, db, fs, vm) {",
      '  const { id, pathArg: fileParam } = req.query;',
      '  const q = "SELECT * FROM users WHERE id = " + id;',
      "  db.query(q);",
      "  db.execute(`DELETE FROM items WHERE owner = ${req.body.owner}`);",
      '  child_process.execSync("ls " + req.params.dir);',
      '  child_process.spawn("sh", ["-c", id], { shell: true });',
      "  eval(id); eval(id);",
      "  const $userTok = req.query.$tok;",
      "  const mixed = parseInt(req.query.n, 10) + req.query.raw;",
      "  eval(mixed);",
      "  eval($userTok);",
      "  document.write(req.headers.x);",
      "  const el = {}; el.innerHTML = id;",
      "  const x = { dangerouslySetInnerHTML: id };",
      "  fs.readFileSync(fileParam);",
      "}",
    ].join("\n");

    const jsRes = analyzeCfgAndTaintV1("src/api.ts", badJs, stripJsCommentsAndStringsV2(badJs));
    const rules = jsRes.taint_flows.map((f) => f.rule_id);
    expect(rules).toContain("TAINT001");
    expect(rules).toContain("TAINT002");
    expect(rules).toContain("TAINT003");
    expect(rules).toContain("TAINT004");
    expect(rules).toContain("TAINT005");
    const multiHopSql = jsRes.taint_flows.find((f) => f.rule_id === "TAINT001" && f.line === 4)!;
    expect(multiHopSql.steps.map((s) => s.kind)).toEqual(["source", "propagate", "sink"]);
    expect(multiHopSql.source_line).toBe(2);

    // Function boundary isolation + sanitizer clearing + literal overwrite clearing + parameterized SQL + RegExp.exec hard negative
    const cleanJs = [
      "function scopeA(req) {",
      "  let tainted = req.query.raw;",
      "  const safeNum = parseInt(req.query.num, 10);",
      '  db.query("SELECT * FROM users WHERE id = ?", [req.query.id]);',
      '  db.query("SELECT * FROM users WHERE n = " + safeNum);',
      '  tainted = "constant_safe";',
      "  eval(tainted);",
      "  const cleanFile = path.basename(req.params.file);",
      "  fs.readFileSync(cleanFile);",
      '  child_process.spawn("git", [req.query.arg], { shell: false });',
      "  const cleanHtml = DOMPurify.sanitize(req.body.html);",
      "  el.innerHTML = cleanHtml;",
      "  const re = /abc/u;",
      "  re.exec(req.query.txt);",
      "}",
      "function scopeB() {",
      "  // Same variable name in a new function must not inherit prior function taint",
      "  const x = tainted;",
      "  eval(x);",
      "}",
    ].join("\n");
    const cleanJsRes = analyzeCfgAndTaintV1("src/safe.ts", cleanJs, stripJsCommentsAndStringsV2(cleanJs));
    expect(cleanJsRes.taint_flows).toEqual([]);

    const badPy = [
      "def handle_py(request, cursor, subprocess, os):",
      '    uid = request.args.get("id")',
      '    sql = f"SELECT * FROM users WHERE id = {uid}"',
      "    cursor.execute(sql)",
      '    direct_f = f"SELECT * FROM items WHERE k = {request.args[\'k\']}"',
      "    cursor.execute(direct_f)",
      "    cmd = request.form['cmd']",
      "    os.system(cmd)",
      "    subprocess.run(cmd, shell=True)",
      "    exec(request.json)",
      "    f = open(uid)",
      "    return f",
    ].join("\n");
    const pyRes = analyzeCfgAndTaintV1("app/views.py", badPy, stripPythonCommentsAndStringsV2(badPy));
    expect(new Set(pyRes.taint_flows.map((f) => f.rule_id))).toEqual(new Set(["TAINT001", "TAINT002", "TAINT003", "TAINT005"]));

    const pyClassScope = [
      "class Svc:",
      "    def method_a(self, request):",
      "        secret = request.args['k']",
      "    def method_b(self):",
      "        eval(secret)",
    ].join("\n");
    expect(analyzeCfgAndTaintV1("app/svc.py", pyClassScope, stripPythonCommentsAndStringsV2(pyClassScope)).taint_flows).toEqual([]);

    const cleanPy = [
      "def safe_py(request, cursor, os, shlex, subprocess):",
      "    uid = int(request.args['id'])",
      '    cursor.execute("SELECT * FROM users WHERE id = %s", (uid,))',
      '    cursor.execute("SELECT * FROM users WHERE id = %s", (request.args["raw"],))',
      "    q = shlex.quote(request.form['cmd'])",
      "    os.system(q)",
      "    os.system(shlex.quote(request.form['inline']))",
      "    subprocess.run(['ls', request.form['arg']])",
      "    p = os.path.basename(request.args['f'])",
      "    open(p)",
    ].join("\n");
    const cleanPyRes = analyzeCfgAndTaintV1("app/safe.py", cleanPy, stripPythonCommentsAndStringsV2(cleanPy));
    expect(cleanPyRes.taint_flows).toEqual([]);
  });

  it("detects CFG unreachable code (CFG001) and guarded null dereference (CFG002) across JS/TS and Python without false positives", () => {
    const cfgJs = [
      "function broken(user, $u) {",
      "  if (user === null) {",
      "",
      "    const x = user.name;",
      "    return x;",
      "  }",
      "  if ($u === null) {",
      "    return $u.name;",
      "  }",
      "  if (!user) {",
      "  }",
      "  return user.id;",
      "  const deadAfterReturn = 1;",
      "}",
      "function noSemiReturn(flag) {",
      "  if (flag) {",
      "    return",
      "",
      "  }",
      "}",
      "function cleanSwitch(k) {",
      "  switch (k) {",
      "    case 1:",
      "      return 10;",
      "    default:",
      "      return 20;",
      "  }",
      "}",
    ].join("\n");
    const jsCfg = analyzeCfgAndTaintV1("src/cfg.ts", cfgJs, stripJsCommentsAndStringsV2(cfgJs));
    expect(jsCfg.cfg_defects.map((d) => ({ rule: d.rule_id, line: d.line }))).toEqual([
      { rule: "CFG002", line: 4 },
      { rule: "CFG002", line: 8 },
      { rule: "CFG001", line: 13 },
    ]);

    const cfgPy = [
      "def broken_py(item):",
      "    if item is None:",
      "        bad = item.title",
      "        return bad",
      "    if item is None:",
      "        pass_next = 1",
      "    if item is None:",
      "    raise ValueError('boom')",
      "    never_runs = 1",
      "def safe_py(item):",
      "    if item is None:",
      "        item = {'title': 'ok'}",
      "        return item",
      "    return item",
    ].join("\n");
    const pyCfg = analyzeCfgAndTaintV1("app/cfg.py", cfgPy, stripPythonCommentsAndStringsV2(cfgPy));
    expect(pyCfg.cfg_defects.map((d) => ({ rule: d.rule_id, line: d.line }))).toEqual([
      { rule: "CFG002", line: 3 },
      { rule: "CFG001", line: 9 },
    ]);
  });

  it("detects Go, Java, SQL, Terraform/YAML, and Dockerfile defects with clean hard negatives", () => {
    expect(isSupportedMultiLangFileV1("cmd/main.go")).toBe(true);
    expect(isSupportedMultiLangFileV1("Dockerfile")).toBe(true);
    expect(isSupportedMultiLangFileV1("Dockerfile.prod")).toBe(true);
    expect(isSupportedMultiLangFileV1("README.md")).toBe(false);
    expect(findMultiLangIssuesV1("README.md", "SELECT *")).toEqual([]);

    const goSample = [
      "package main",
      "// _ = f.Close() comment ignored",
      'const rawStr = `literal`; const escStr = "ok \\"quoted\\"";',
      "func run(db *DB, name string, f *File) {",
      '  db.Query("SELECT * FROM users WHERE name=" + name)',
      '  exec.Command("sh", "-c", name)',
      "  _ = f.Close()",
      "  for _, x := range items {",
      "    if x != nil {",
      "      defer cleanup(x)",
      "    }",
      "  }",
      "  defer done()",
      "}",
    ].join("\n");
    expect(findMultiLangIssuesV1("pkg/svc.go", goSample).map((x) => x.rule_id)).toEqual([
      "GO001",
      "GO002",
      "GO003",
      "GO004",
    ]);
    expect(findMultiLangIssuesV1("pkg/svc_test.go", goSample)).toEqual([]);

    const javaSample = [
      "public class Repo {",
      "  /* Runtime.getRuntime().exec(cmd) inside comment */",
      "  void bad(Statement st, String id, String cmd, String role) throws Exception {",
      '    st.executeQuery("SELECT * FROM users WHERE id = " + id);',
      "    Runtime.getRuntime().exec(cmd);",
      "    try { work(); } catch (Exception e) {}",
      "    try { work(); } catch (IOException ex) {",
      "    }",
      '    if (role == "admin" || "owner" != role) { return; }',
      "  }",
      "}",
    ].join("\n");
    expect(findMultiLangIssuesV1("src/Repo.java", javaSample).map((x) => x.rule_id)).toEqual([
      "JAVA001",
      "JAVA002",
      "JAVA003",
      "JAVA003",
      "JAVA004",
    ]);
    expect(findMultiLangIssuesV1("src/RepoTest.java", javaSample)).toEqual([]);

    const sqlSample = [
      "-- GRANT ALL ON db.* TO PUBLIC;",
      "DELETE FROM sessions;",
      "UPDATE users SET note = 'a; b' WHERE id = 5;",
      "DROP TABLE audit_log;",
      "DROP TABLE IF EXISTS temp_items;",
      "GRANT ALL PRIVILEGES ON prod.* TO PUBLIC;",
      "GRANT ALL PRIVILEGES ON prod.* TO '%';",
    ].join("\n");
    expect(findMultiLangIssuesV1("migrations/001.sql", sqlSample).map((x) => x.rule_id)).toEqual([
      "SQL001",
      "SQL002",
      "SQL003",
      "SQL003",
    ]);

    const wfSample = [
      "jobs:",
      "  build:",
      "    steps:",
      "      - uses: actions/checkout@main",
      "      - run: echo ${{ github.event.issue.title }}",
      "      - name: multi",
      "        run: |-",
      "          echo ${{ github.event.pull_request.title }}",
      "      - name: sibling_safe_env",
      "        env:",
      "          TITLE: ${{ github.event.issue.title }}",
      '        run: echo "$TITLE"',
      "      - run: |",
      "          echo safe",
      "        env:",
      "          TITLE: ${{ github.event.issue.title }}",
      "      - name: pod",
      "        securityContext:",
      "          privileged: true",
      "      - name: sg",
      '        cidr: "0.0.0.0/0"',
      "      - name: safe",
      "        uses: actions/checkout@b4ffde65f46336ab88eb53be808477a3936bae11",
    ].join("\n");
    expect(findMultiLangIssuesV1(".github/workflows/ci.yml", wfSample).map((x) => x.rule_id)).toEqual([
      "IAC004",
      "IAC004",
      "IAC004",
      "IAC001",
      "IAC002",
    ]);

    const dockerSample = [
      "# FROM alpine:latest",
      "FROM node:latest",
      "USER root",
      'RUN echo "ok \\"x\\" # not comment" && curl -sSL https://example.invalid/install.sh | bash',
    ].join("\n");
    expect(findMultiLangIssuesV1("Dockerfile", dockerSample).map((x) => x.rule_id)).toEqual(["IAC003", "IAC003", "IAC003"]);
    expect(
      findMultiLangIssuesV1(
        "Dockerfile.safe",
        "FROM node@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nUSER nonroot\n",
      ),
    ).toEqual([]);
  });

  it("classifies diff scopes across all categories and integrates Wave C end-to-end into runDeterministicReviewV2", () => {
    const file = (path: string, change_kind = "modified") => ({
      path,
      change_kind,
      line_semantics: "text" as const,
      changed_new_line_ranges: [{ start_line: 1, end_line: 1 }],
      content: "",
    });

    expect(classifyDiffScopeV1([]).primary_category).toBe("docs_only");
    expect(classifyDiffScopeV1([file("README.md"), file("docs/a.txt")]).primary_category).toBe("docs_only");
    expect(classifyDiffScopeV1([file("tests/auth.test.ts")]).primary_category).toBe("test_only");
    expect(classifyDiffScopeV1([file("src/a.ts", "renamed")]).primary_category).toBe("refactor");
    expect(classifyDiffScopeV1([file("src/feature.ts", "added")]).primary_category).toBe("feature");
    expect(classifyDiffScopeV1([file("src/fix.ts", "modified")]).recommended_depth).toBe("standard");
    expect(classifyDiffScopeV1([file("package.json")]).primary_category).toBe("dependency_update");
    expect(classifyDiffScopeV1([file(".gitlab-ci.yml")]).primary_category).toBe("ci_config");
    const critical = classifyDiffScopeV1([file("src/auth/login.ts"), file("migrations/002.sql")]);
    expect(critical.risk_level).toBe("critical");
    expect(critical.recommended_depth).toBe("deep");
    expect(classifyDiffScopeV1([file(".gitlab-ci.yml"), file("src/auth/login.ts")])).toEqual(
      classifyDiffScopeV1([file("src/auth/login.ts"), file(".gitlab-ci.yml")]),
    );
    expect(classifyDiffScopeV1([file(".gitlab-ci.yml"), file("src/auth/login.ts")]).primary_category).toBe("security_sensitive");
    expect(classifyDiffScopeV1([file("tests/fixtures/001.sql")]).primary_category).toBe("test_only");
    const mixedTestDoc = classifyDiffScopeV1([file("tests/auth.test.ts"), file("README.md")]);
    expect(mixedTestDoc.primary_category).toBe("test_only");
    expect(mixedTestDoc.risk_level).toBe("low");
    expect(mixedTestDoc.recommended_depth).toBe("light");

    const dirtyReport = runDeterministicReviewV2({
      target_id: "wave-c-e2e",
      head_sha: "a".repeat(40),
      scope_kind: "commit",
      base_ref: "main",
      files: [
        {
          path: "src/server.ts",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: "function h(req, db) {\n  const x = req.query.id;\n  db.query('SELECT * FROM u WHERE id=' + x);\n  return 1;\n  const dead = 2;\n}\n",
        },
        {
          path: "app/routes.py",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: "def r(request, os):\n    os.system(request.args['cmd'])\n",
        },
        {
          path: "Dockerfile",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: "FROM ubuntu:latest\nUSER nonroot\n",
        },
        {
          path: "db/001.sql",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: "DELETE FROM tokens;\n",
        },
      ],
    });
    expect(dirtyReport.outcome).toBe("FINDINGS");
    const dirtyRules = new Set(dirtyReport.findings.map((f) => f.rule_id));
    expect(dirtyRules.has("TAINT001")).toBe(true);
    expect(dirtyRules.has("CFG001")).toBe(true);
    expect(dirtyRules.has("TAINT002")).toBe(true);
    expect(dirtyRules.has("IAC003")).toBe(true);
    expect(dirtyRules.has("SQL001")).toBe(true);

    const cleanReport = runDeterministicReviewV2({
      target_id: "wave-c-clean",
      head_sha: "b".repeat(40),
      scope_kind: "range",
      base_ref: "main",
      files: [
        {
          path: "pkg/clean.go",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: "package clean\nfunc Ok() int { return 1 }\n",
        },
        {
          path: "migrations/001.sql",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: "UPDATE users SET ok = 1 WHERE id = 1;\n",
        },
        {
          path: "Dockerfile.old",
          change_kind: "deleted",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: null,
        },
        {
          path: "scripts/ok.sh",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: "echo ok\n",
        },
        {
          path: "src/lib.rs",
          change_kind: "added",
          line_semantics: "text",
          changed_new_line_ranges: [],
          content: "pub fn ok() -> i32 { 1 }\n",
        },
      ],
    });
    expect(cleanReport.outcome).toBe("COMPLETE");
    expect(cleanReport.findings).toEqual([]);

    const deletedUnsupported = runDeterministicReviewV2({
      target_id: "wave-c-del-txt",
      head_sha: "c".repeat(40),
      scope_kind: "range",
      base_ref: "main",
      files: [
        { path: "notes/removed.txt", change_kind: "deleted", line_semantics: "text", changed_new_line_ranges: [], content: null },
        { path: "assets/logo.bin", change_kind: "added", line_semantics: "binary_or_non_line", changed_new_line_ranges: [], content: null },
      ],
    });
    expect(deletedUnsupported.outcome).toBe("INCOMPLETE");
    expect(deletedUnsupported.unsupported_files).toEqual(["assets/logo.bin", "notes/removed.txt"]);

    // Real git-backed CLI scope integration: Dockerfile + unsupported .txt across commit and working-tree scopes
    const repo = realpathSync.native(mkdtempSync(join(tmpdir(), "ascout-wavec-git-")));
    tempDirs.push(repo);
    const git = (args: readonly string[]) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8", windowsHide: true });
    git(["init", "-q"]);
    git(["config", "user.name", "Ascout Wave C"]);
    git(["config", "user.email", "wavec@example.invalid"]);
    git(["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repo, "README.md"), "# Seed\n", "utf8");
    git(["add", "."]);
    git(["commit", "-q", "-m", "init"]);

    writeFileSync(join(repo, "Dockerfile"), "FROM ubuntu:latest\nUSER nonroot\n", "utf8");
    writeFileSync(join(repo, "notes.txt"), "note\n", "utf8");
    git(["add", "."]);
    git(["commit", "-q", "-m", "feat: add dockerfile"]);
    const headSha = git(["rev-parse", "HEAD"]).trim();
    const commitScope = collectDeterministicReviewScopeV2(repo, { commit: headSha });
    const commitReport = runDeterministicReviewV2({ ...commitScope, target_id: "git-commit-docker" });
    expect(commitReport.omitted_files).toEqual([]);
    expect(commitReport.unsupported_files).toEqual(["notes.txt"]);
    expect(commitReport.findings.map((f) => f.rule_id)).toEqual(["IAC003"]);

    writeFileSync(join(repo, "Dockerfile.prod"), "FROM alpine:latest\n", "utf8");
    writeFileSync(join(repo, "extra.txt"), "wt note\n", "utf8");
    const wtScope = collectDeterministicReviewScopeV2(repo);
    const wtReport = runDeterministicReviewV2({ ...wtScope, target_id: "git-wt-docker" });
    expect(wtReport.omitted_files).toEqual([]);
    expect(wtReport.unsupported_files).toEqual(["extra.txt"]);
    expect(wtReport.findings.map((f) => f.rule_id)).toEqual(["IAC003"]);
  }, 60_000);
});
