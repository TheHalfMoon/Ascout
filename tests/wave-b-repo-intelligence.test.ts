import { createHash, } from "node:crypto";
import { execFileSync } from "node:child_process";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  analyzeChangeImpactV1,
  buildRepoIntelligenceGraphV1,
  collectGitHistoryIntelV1,
  evaluateArchitecturalBoundariesV1,
  loadBoundaryRulesV1,
  resolveModulePathV1,
  retrieveReviewContextV1,
} from "../src/intelligence/graph-engine.js";
import { buildOrUpdateRepoIndexV1, readOptionalHeadShaV1 } from "../src/intelligence/index-store.js";
import { detectIntelLanguageV1, isTestFilePathV1, parseFileIntelV1, tryLoadTypeScriptCompilerV1 } from "../src/intelligence/parsers.js";
import type { ArchitecturalBoundaryRuleV1 } from "../src/intelligence/types.js";
import { runHardenedGitReadOnlyV1 } from "../src/git.js";

const tempDirs: string[] = [];

function makeTempGitRepo(prefix = "ascout-waveb-"): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  const git = (args: readonly string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore", windowsHide: true });
  git(["init", "-q"]);
  git(["config", "user.name", "Ascout Wave B"]);
  git(["config", "user.email", "waveb@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, "README.md"), "# Wave B Repo\n", "utf8");
  git(["add", "."]);
  git(["commit", "-q", "-m", "init"]);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe("Wave B: Repository Intelligence Parsers, Incremental Index & Multi-Graph Engine", () => {
  it("extracts symbols, imports, calls, types, env, routes & schemas across 9 languages (TS AST + zero-dep fallback)", () => {
    expect(tryLoadTypeScriptCompilerV1()).not.toBeNull();
    expect(tryLoadTypeScriptCompilerV1(() => ({}))).toBeNull();
    expect(
      tryLoadTypeScriptCompilerV1(() => {
        throw new Error("missing");
      }),
    ).toBeNull();
    expect(detectIntelLanguageV1("asset.png")).toBeNull();
    expect(parseFileIntelV1("asset.png", "binary")).toBeNull();
    expect(isTestFilePathV1("tests\\unit.test.ts")).toBe(true);
    expect(isTestFilePathV1("src/index.ts")).toBe(false);

    const tsSample = [
      'import DefaultMod, * as NsMod from "./ns.js";',
      'import { helper, unused } from "./util.js";',
      'export { reExp } from "./re.js";',
      'export * from "./star.js";',
      "function privateHelper() { return 1; }",
      "export interface BaseSvc { run(): void; }",
      "export class UserService extends BaseBase implements BaseSvc {",
      "  process() { return helper(process.env.Z_KEY, process.env.A_KEY); }",
      "}",
      "export type UserId = string;",
      "export const DEFAULT_TIMEOUT = 1000;",
      "export function handleAuth(req: string) {",
      '  app.post("/v1/z", () => 1); app.get("/v1/auth", () => helper(req));',
      "  (() => 1)();",
      "  return DefaultMod(NsMod);",
      "}",
      'it("verifies auth", () => { handleAuth("ok"); });',
    ].join("\n");

    const tsAstRec = parseFileIntelV1("src/auth.ts", tsSample, { useTsAst: true })!;
    expect(tsAstRec.language).toBe("typescript");
    expect(tsAstRec.exports).toContain("UserService");
    expect(tsAstRec.exports).toContain("handleAuth");
    expect(tsAstRec.exports).toContain("DEFAULT_TIMEOUT");
    expect(tsAstRec.imports).toHaveLength(4);
    expect(tsAstRec.type_relations.some((t) => t.relation === "implements" && t.target === "BaseSvc")).toBe(true);
    expect(tsAstRec.env_refs.map((e) => e.name)).toContain("A_KEY");
    expect(tsAstRec.env_refs.map((e) => e.name)).toContain("Z_KEY");
    expect(tsAstRec.routes.some((r) => r.method === "GET" && r.path === "/v1/auth")).toBe(true);
    expect(tsAstRec.calls.some((c) => c.callee === "helper" && c.caller === "handleAuth")).toBe(true);
    expect(tsAstRec.symbols.some((s) => s.kind === "test" && s.name === "verifies auth")).toBe(true);

    const fallbackSample = [
      "// comment ignored",
      'import TopDefault, * as AllMod from "./ns.js";',
      'import { helper as h } from "./util.js";',
      "export class ChildCtrl extends BaseCtrl implements Runnable, Closeable {}",
      "export const PORT_NUM = 8080;",
      "export function runRoute() {",
      '  router.get("/v1/z", () => 1); router.post("/v1/items", () => h(process.env.DB_URL));',
      "  if (true) return helper();",
      "}",
      'test("routes post", () => {});',
    ].join("\n");
    const fallbackRec = parseFileIntelV1("src/ctrl.js", fallbackSample, { useTsAst: false })!;
    expect(fallbackRec.language).toBe("javascript");
    expect(fallbackRec.exports).toEqual(["ChildCtrl", "PORT_NUM", "runRoute"]);
    expect(fallbackRec.type_relations.some((t) => t.relation === "implements" && t.target === "Closeable")).toBe(true);
    expect(fallbackRec.env_refs[0]!.name).toBe("DB_URL");
    expect(fallbackRec.routes[0]!.method).toBe("POST");

    const customAst = parseFileIntelV1("src/min.ts", "function f() {}", {
      loadModule: () => ({
        ScriptTarget: { ESNext: 99 },
        SyntaxKind: { SourceFile: 1, FunctionDeclaration: 2, MethodDeclaration: 3 },
        createSourceFile: () => ({ kind: 1, pos: 0, getLineAndCharacterOfPosition: () => ({ line: 0, character: 0 }) }),
        forEachChild: (n: { kind: number }, cb: (c: unknown) => void) => {
          if (n.kind === 1) {
            cb({ kind: 2, pos: 0, name: { text: "minimalFn" } });
            cb({ kind: 3, pos: 0, name: { text: "minMethod" } });
          }
        },
      }),
    })!;
    expect(customAst.symbols[0]).toMatchObject({ name: "minimalFn", signature_hint: "arity=0" });
    expect(customAst.symbols[1]).toMatchObject({ name: "minMethod", signature_hint: "arity=0" });

    const pySample = [
      "# comment",
      "from app.db import get_conn as conn",
      "import os, sys as s",
      "class UserRepo(BaseRepo):",
      "    def fetch(self):",
      '        return os.getenv("PY_SECRET")',
      '@router.get("/health")',
      "def health():",
      "    return conn()",
      "def test_health():",
      "    assert health()",
    ].join("\n");
    const pyRec = parseFileIntelV1("app/api.py", pySample)!;
    expect(pyRec.language).toBe("python");
    expect(pyRec.routes[0]).toMatchObject({ method: "GET", path: "/health", handler: "health" });
    expect(pyRec.symbols.some((s) => s.kind === "test" && s.name === "test_health")).toBe(true);
    expect(pyRec.type_relations[0]).toMatchObject({ subtype: "UserRepo", target: "BaseRepo" });

    const rsSample = [
      "// rust comment",
      "use crate::store;",
      "pub mod config;",
      "pub struct AppState {}",
      "pub trait Verifier {}",
      "impl Verifier for AppState {}",
      "pub async fn verify_sig() {",
      '    let _ = std::env::var("RS_KEY");',
      "    for _ in 0..1 { helper(); }",
      "}",
    ].join("\n");
    const rsRec = parseFileIntelV1("src/lib.rs", rsSample)!;
    expect(rsRec.language).toBe("rust");
    expect(rsRec.exports).toContain("verify_sig");
    expect(rsRec.type_relations[0]).toMatchObject({ relation: "impl_trait", target: "Verifier", subtype: "AppState" });
    expect(rsRec.env_refs[0]!.name).toBe("RS_KEY");

    const goSample = [
      "// go comment",
      "import (",
      '  "fmt"',
      '  "example.com/pkg/store"',
      ")",
      'import "net/http"',
      "type Config struct {}",
      "func StartServer() {",
      '  if true { fmt.Println(os.Getenv("GO_PORT")) }',
      "}",
      "func TestStartServer() {}",
    ].join("\n");
    const goRec = parseFileIntelV1("cmd/server.go", goSample)!;
    expect(goRec.language).toBe("go");
    expect(goRec.exports).toEqual(["Config", "StartServer", "TestStartServer"]);
    expect(goRec.env_refs[0]!.name).toBe("GO_PORT");

    const javaSample = [
      "// java",
      "import com.acme.BaseHandler;",
      "public class OrderCtrl extends BaseHandler implements Serializable, AutoCloseable {",
      '  @PostMapping("/orders")',
      "  public void create() {}",
      "}",
    ].join("\n");
    const javaRec = parseFileIntelV1("src/OrderCtrl.java", javaSample)!;
    expect(javaRec.routes[0]).toMatchObject({ method: "POST", path: "/orders" });
    expect(javaRec.type_relations).toHaveLength(3);

    const sqlRec = parseFileIntelV1(
      "db/001.sql",
      "CREATE TABLE IF NOT EXISTS z_tbl (id INT); CREATE TABLE a_tbl (id INT);\nCREATE UNIQUE INDEX idx_users ON z_tbl (id);\n",
    )!;
    expect(sqlRec.schemas).toHaveLength(3);

    const yamlRec = parseFileIntelV1(
      "k8s/api.yaml",
      "kind: Deployment\npaths:\n  /v1/users:\n    get: {}\nenv:\n  TOKEN: ${{ env.CI_TOKEN }}\n",
    )!;
    expect(yamlRec.schemas.map((s) => s.operation)).toEqual(["k8s_kind", "openapi_path"]);
    expect(yamlRec.env_refs[0]!.name).toBe("CI_TOKEN");

    const jsonOk = parseFileIntelV1("package.json", '{"name":"demo","version":"1.0.0"}')!;
    expect(jsonOk.symbols.map((s) => s.name)).toContain("name");
    const jsonArr = parseFileIntelV1("list.json", "[1,2,3]")!;
    expect(jsonArr.symbols).toHaveLength(0);
    const jsonBad = parseFileIntelV1("broken.json", "{bad")!;
    expect(jsonBad.symbols).toHaveLength(0);
  });

  it("maintains content-verified incremental .ascout/index/ shards and defeats poisoned/corrupt index tampering", () => {
    expect(readOptionalHeadShaV1(tmpdir())).toBeNull();
    const repo = makeTempGitRepo();
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, ".ascout", "index"), { recursive: true });
    mkdirSync(join(repo, "node_modules", "ignored"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "ignored", "index.js"), "export const x = 1;\n", "utf8");
    // Ensure two files deterministically share a 2-hex shard bucket
    const targetPrefix = createHash("sha256").update("src/a.ts").digest("hex").slice(0, 2);
    let peerName = "src/peer0.ts";
    for (let k = 1; k < 2000; k += 1) {
      const candidate = `src/peer${k}.ts`;
      if (createHash("sha256").update(candidate).digest("hex").slice(0, 2) === targetPrefix) {
        peerName = candidate;
        break;
      }
    }
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n", "utf8");
    writeFileSync(join(repo, peerName), "export const p = 1;\n", "utf8");
    writeFileSync(join(repo, "src", "b.ts"), "export const b = 2;\n", "utf8");
    writeFileSync(join(repo, "src", "bin.png"), "not-code", "utf8");
    writeFileSync(join(repo, "src", "huge.ts"), "x".repeat(500), "utf8");
    writeFileSync(join(repo, "src", "hl_src.ts"), "export const hl = 1;\n", "utf8");
    symlinkSync(join(repo, "src"), join(repo, "symdir"), process.platform === "win32" ? "junction" : "dir");
    linkSync(join(repo, "src", "hl_src.ts"), join(repo, "src", "hardlink.ts"));

    // maxFiles: 0 triggers early walk exit cleanly; empty .ascout/index hits missing manifest branch
    expect(buildOrUpdateRepoIndexV1(repo, { maxFiles: 0, persist: false }).stats.total_files).toBe(0);
    const dryRun = buildOrUpdateRepoIndexV1(repo, { persist: false, headSha: null });
    expect(dryRun.stats.reparsed_count).toBe(4);

    rmSync(join(repo, "src", "hl_src.ts"), { force: true });
    rmSync(join(repo, "src", "hardlink.ts"), { force: true });
    const initial = buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256, maxFiles: 10 });
    expect(initial.stats.total_files).toBe(3);
    expect(initial.stats.reparsed_count).toBe(3);
    expect(initial.stats.reused_count).toBe(0);
    expect(initial.stats.skipped_count).toBeGreaterThanOrEqual(2);
    expect(initial.stats.poisoned_or_invalid_resets).toBe(0);

    // Trigger maxFiles truncation branch cleanly
    const capped = buildOrUpdateRepoIndexV1(repo, { maxFiles: 1, persist: false });
    expect(capped.stats.total_files).toBe(1);
    expect(capped.stats.skipped_count).toBeGreaterThanOrEqual(1);

    // Incremental update: modify a.ts, remove b.ts, add c.ts (keeping a distinct file unchanged!)
    writeFileSync(join(repo, "src", "keep.ts"), "export const keep = true;\n", "utf8");
    buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 });
    writeFileSync(join(repo, "src", "a.ts"), "export const a = 99;\n", "utf8");
    rmSync(join(repo, "src", "b.ts"), { force: true });
    writeFileSync(join(repo, "src", "c.ts"), "export const c = 3;\n", "utf8");
    const inc = buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 });
    expect(inc.stats.reused_count).toBe(2); // keep.ts + peer file reused!
    expect(inc.stats.reparsed_count).toBe(2); // a.ts + c.ts
    expect(inc.stats.removed_count).toBe(1); // b.ts deleted

    // Poisoning test 1a: tamper exports WITHOUT touching (path, sha256, byte_size) or shard_digests -> caught by shard SHA-256
    const manifestPath = join(repo, ".ascout", "index", "manifest.json");
    const updateDigestAndWrite = (shardId: string, raw: string) => {
      const m = JSON.parse(readFileSync(manifestPath, "utf8")) as { shard_digests: Record<string, string> };
      m.shard_digests[shardId] = createHash("sha256").update(raw, "utf8").digest("hex");
      writeFileSync(manifestPath, JSON.stringify(m), "utf8");
    };
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      shards: Record<string, { shard_id: string }>;
      shard_digests: Record<string, string>;
    };
    const keepShardId = manifest.shards["src/keep.ts"]!.shard_id;
    const keepShardPath = join(repo, ".ascout", "index", `${keepShardId}.json`);
    const origKeepShard = JSON.parse(readFileSync(keepShardPath, "utf8")) as {
      records: ({ path: string; sha256: string; exports?: string[] })[];
    };
    origKeepShard.records[0]!.exports = ["POISONED_SAME_FILE_HASH"];
    writeFileSync(keepShardPath, JSON.stringify(origKeepShard), "utf8");
    const afterSameHashPoison = buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 });
    expect(afterSameHashPoison.stats.poisoned_or_invalid_resets).toBeGreaterThan(0);
    expect(afterSameHashPoison.records.find((r) => r.path === "src/keep.ts")!.exports).not.toContain("POISONED_SAME_FILE_HASH");

    // Poisoning test 1b: even with matching manifest shard digest, schema & pointer validation catches bad records
    const shardObj = JSON.parse(readFileSync(keepShardPath, "utf8")) as {
      records: ({ path: string; sha256: string; exports?: string[] })[];
    };
    const first = { ...shardObj.records[0]! };
    delete first.exports;
    const rawMissingArr = JSON.stringify({ records: [first, "bad-entry"] });
    writeFileSync(keepShardPath, rawMissingArr, "utf8");
    updateDigestAndWrite(keepShardId, rawMissingArr);
    expect(buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 }).stats.poisoned_or_invalid_resets).toBe(2);

    const shardObj2 = JSON.parse(readFileSync(keepShardPath, "utf8")) as {
      records: { path: string; sha256: string; exports: string[] }[];
    };
    shardObj2.records[0]!.sha256 = "0".repeat(64);
    const rawMismatch = JSON.stringify(shardObj2);
    writeFileSync(keepShardPath, rawMismatch, "utf8");
    updateDigestAndWrite(keepShardId, rawMismatch);
    expect(buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 }).stats.poisoned_or_invalid_resets).toBe(1);

    // Poisoning test 2: non-array shard JSON / unreadable shard / corrupt manifest / invalid pointer / symlinked index dir
    const rawNonArr = JSON.stringify({ records: "invalid" });
    writeFileSync(keepShardPath, rawNonArr, "utf8");
    updateDigestAndWrite(keepShardId, rawNonArr);
    expect(buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 }).stats.poisoned_or_invalid_resets).toBe(1);
    writeFileSync(keepShardPath, "{corrupt", "utf8");
    updateDigestAndWrite(keepShardId, "{corrupt");
    expect(buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 }).stats.poisoned_or_invalid_resets).toBe(1);
    rmSync(keepShardPath, { force: true });
    expect(buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 }).stats.poisoned_or_invalid_resets).toBe(1);
    const mNoDigest = JSON.parse(readFileSync(manifestPath, "utf8")) as { shard_digests: Record<string, string> };
    delete mNoDigest.shard_digests[keepShardId];
    writeFileSync(manifestPath, JSON.stringify(mNoDigest), "utf8");
    expect(buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 }).stats.poisoned_or_invalid_resets).toBe(1);

    writeFileSync(manifestPath, "{corrupt", "utf8");
    expect(buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 }).stats.poisoned_or_invalid_resets).toBe(1);
    writeFileSync(manifestPath, JSON.stringify({ schema_version: 99, parser_version: "0.0.0", shards: {}, shard_digests: {} }), "utf8");
    expect(buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 }).stats.poisoned_or_invalid_resets).toBe(1);
    writeFileSync(manifestPath, JSON.stringify({ schema_version: 1, parser_version: "1.0.0", shards: { "x.ts": { shard_id: "BAD", sha256: "nope", byte_size: 1 } }, shard_digests: {} }), "utf8");
    expect(buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 }).stats.poisoned_or_invalid_resets).toBe(1);
    writeFileSync(join(repo, ".ascout", "index", "dead.txt"), "x", "utf8");
    mkdirSync(join(repo, ".ascout", "index", "ff"), { recursive: true });
    rmSync(manifestPath, { force: true });
    linkSync(join(repo, "README.md"), manifestPath);
    expect(buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256 }).stats.poisoned_or_invalid_resets).toBe(1);
    expect(readFileSync(join(repo, ".ascout", "index", "dead.txt"), "utf8")).toBe("x");

    rmSync(join(repo, ".ascout", "index"), { recursive: true, force: true });
    symlinkSync(join(repo, "src"), join(repo, ".ascout", "index"), process.platform === "win32" ? "junction" : "dir");
    expect(buildOrUpdateRepoIndexV1(repo, { maxFileBytes: 256, persist: false }).stats.poisoned_or_invalid_resets).toBe(1);
  }, 60_000);

  it("constructs all 6 graphs, extracts real git churn/co-change coupling, checks boundaries, and computes bounded blast radius & context", () => {
    const repo = makeTempGitRepo();
    const git = (args: readonly string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore", windowsHide: true });

    // Exercise loadBoundaryRulesV1 before .ascout exists
    expect(loadBoundaryRulesV1(repo)).toEqual([]);

    mkdirSync(join(repo, "src", "core"), { recursive: true });
    mkdirSync(join(repo, "src", "api", "sub"), { recursive: true });
    mkdirSync(join(repo, "tests"), { recursive: true });
    mkdirSync(join(repo, "app", "subpkg"), { recursive: true });
    mkdirSync(join(repo, "pkg", "auth"), { recursive: true });
    mkdirSync(join(repo, "rootgo"), { recursive: true });
    mkdirSync(join(repo, "com", "acme"), { recursive: true });
    mkdirSync(join(repo, ".ascout"), { recursive: true });

    writeFileSync(join(repo, "src", "core", "iface.ts"), "export interface UnimportedIf { ping(): void; }\n", "utf8");
    writeFileSync(join(repo, "src", "core", "direct.ts"), "export const directVal = 1;\n", "utf8");
    writeFileSync(join(repo, "src", "core", "db.ts"), "export function queryDb(sql: string) { return sql + process.env.DB_URL + process.env.SINGLE_ENV; }\n", "utf8");
    writeFileSync(join(repo, "src", "core", "sibling.ts"), 'import { apiHandler } from "../api/handler.js";\nimport { directVal } from "./direct.ts";\nexport function bad() { return apiHandler() + directVal; }\n', "utf8");
    writeFileSync(join(repo, "src", "api", "sub", "index.ts"), "export const subIdx = 1;\n", "utf8");
    writeFileSync(join(repo, "src", "api", "handler.ts"), 'import { queryDb } from "../core/db.js";\nimport { subIdx } from "./sub";\nexport interface HandlerIf {}\nexport class HeuristicImpl implements UnimportedIf { ping() {} }\nexport function apiHandler() { app.get("/users", () => queryDb("SELECT 1")); return subIdx; }\nexport function heuristicCall() { return queryDb("x"); }\n', "utf8");
    writeFileSync(join(repo, "src", "api", "consumer.ts"), 'import { apiHandler, HandlerIf } from "./handler.js";\nexport class ApiImpl implements HandlerIf {}\nexport function run() { return apiHandler(); }\n', "utf8");
    writeFileSync(join(repo, "tests", "db.test.ts"), 'import { queryDb } from "../src/core/db.js";\nit("q", () => queryDb("1"));\n', "utf8");
    writeFileSync(join(repo, "tests", "handler.test.ts"), 'it("stem match", () => {});\n', "utf8");
    writeFileSync(join(repo, "app", "util.py"), "def py_ok():\n    return 1\n", "utf8");
    writeFileSync(join(repo, "app", "subpkg", "__init__.py"), "INIT_VAL = 1\n", "utf8");
    writeFileSync(join(repo, "app", "main.py"), "from app.util import py_ok\nimport app.subpkg\nimport os\nos.getenv('DB_URL')\n", "utf8");
    writeFileSync(join(repo, "pkg", "auth", "a.go"), 'package auth\nfunc Auth() {}\n', "utf8");
    writeFileSync(join(repo, "rootgo", "r.go"), "package rootgo\nfunc R() {}\n", "utf8");
    writeFileSync(join(repo, "pkg", "main.go"), 'package main\nimport "example.com/pkg/auth"\nfunc Main() { Auth() }\n', "utf8");
    writeFileSync(join(repo, "src", "store.rs"), "pub fn rs_fn() {}\n", "utf8");
    writeFileSync(join(repo, "src", "rs_user.rs"), "use crate::store;\n", "utf8");
    writeFileSync(join(repo, "com", "acme", "Svc.java"), "public class Svc {}\n", "utf8");
    writeFileSync(join(repo, "com", "acme", "Caller.java"), "import com.acme.Svc;\npublic class Caller {}\n", "utf8");
    writeFileSync(join(repo, "db.sql"), "CREATE TABLE users (id INT);\n", "utf8");
    writeFileSync(join(repo, "openapi.yaml"), "paths:\n  /users:\n    get: {}\n", "utf8");
    git(["add", "."]);
    git(["commit", "-q", "-m", "chore: seed base fixtures"]);

    // Co-change commits for 2 pairs (to hit tie-breaker sort & minCochange skip) + 1 single-file commit
    for (let i = 1; i <= 3; i += 1) {
      writeFileSync(join(repo, "src", "core", "db.ts"), `export function queryDb(sql: string) { return sql + process.env.DB_URL + process.env.SINGLE_ENV + "${i}"; }\n`, "utf8");
      writeFileSync(join(repo, "src", "api", "handler.ts"), `import { queryDb } from "../core/db.js";\nimport { subIdx } from "./sub";\nexport interface HandlerIf {}\nexport class HeuristicImpl implements UnimportedIf { ping() {} }\nexport function apiHandler() { app.get("/users", () => queryDb("${i}")); return subIdx; }\nexport function heuristicCall() { return queryDb("x"); }\n`, "utf8");
      writeFileSync(join(repo, "app", "util.py"), `def py_ok():\n    return ${i}\n`, "utf8");
      writeFileSync(join(repo, "app", "main.py"), `from app.util import py_ok\nimport app.subpkg\nimport os\nos.getenv('DB_URL') # ${i}\n`, "utf8");
      git(["add", "."]);
      git(["commit", "-q", "-m", i === 3 ? "fix: align db and handler __ASCOUT_COMMIT__ \x1e safe" : `feat: step ${i}`]);
    }
    writeFileSync(join(repo, "src", "core", "direct.ts"), "export const directVal = 2;\n", "utf8");
    git(["add", "."]);
    git(["commit", "-q", "-m", "chore: single file"]);

    // Hardened git runner edge checks (null resolver, missing executable ENOENT, tiny maxBuffer ENOBUFS)
    expect(runHardenedGitReadOnlyV1(repo, ["--version"], { resolveGitExecutable: () => null }).status).toBeNull();
    expect(runHardenedGitReadOnlyV1(repo, ["--version"], { resolveGitExecutable: () => join(repo, "missing-git-bin") }).stdout).toBe("");
    expect(runHardenedGitReadOnlyV1(repo, ["log"], { maxBuffer: 8 }).truncated).toBe(true);

    const indexRes = buildOrUpdateRepoIndexV1(repo);
    const graph = buildRepoIntelligenceGraphV1(indexRes.records);

    // Module resolution checks across languages
    expect(resolveModulePathV1("src/api/handler.ts", "../core/db.js", graph.recordByPath)).toBe("src/core/db.ts");
    expect(resolveModulePathV1("src/rs_user.rs", "crate::store", graph.recordByPath)).toBe("src/store.rs");
    expect(resolveModulePathV1("app/main.py", "app.util", graph.recordByPath)).toBe("app/util.py");
    expect(resolveModulePathV1("app/main.py", "app.subpkg", graph.recordByPath)).toBe("app/subpkg/__init__.py");
    expect(resolveModulePathV1("src/core/sibling.ts", "./direct.ts", graph.recordByPath)).toBe("src/core/direct.ts");
    expect(resolveModulePathV1("pkg/main.go", "example.com/pkg/auth", graph.recordByPath)).toBe("pkg/auth/a.go");
    expect(resolveModulePathV1("pkg/main.go", "rootgo", graph.recordByPath)).toBe("rootgo/r.go");
    expect(resolveModulePathV1("src/api/handler.ts", "node:fs", graph.recordByPath)).toBeNull();
    expect(resolveModulePathV1("com/acme/Caller.java", "com.acme.Svc", graph.recordByPath)).toBe("com/acme/Svc.java");
    expect(resolveModulePathV1("com/acme/Caller.java", "Svc", graph.recordByPath)).toBe("com/acme/Svc.java");
    expect(graph.edges.some((e) => e.kind === "import" && e.from_file === "com/acme/Caller.java" && e.to_file === "com/acme/Svc.java")).toBe(true);
    expect(resolveModulePathV1("src/api/handler.ts", "./does-not-exist.js", graph.recordByPath)).toBeNull();
    expect(resolveModulePathV1("root.ts", "./does-not-exist.js", graph.recordByPath)).toBeNull();

    // All 6 edge kinds present
    const edgeKinds = new Set(graph.edges.map((e) => e.kind));
    expect(edgeKinds).toEqual(new Set(["import", "call", "type", "test", "config", "api_schema"]));
    expect(graph.testsBySourceFile.get("src/api/handler.ts")).toContain("tests/handler.test.ts");

    // Git history & co-change warnings in both directions
    const hist = collectGitHistoryIntelV1(repo);
    expect(hist.commits_scanned).toBeGreaterThanOrEqual(4);
    expect(hist.files["src/core/db.ts"]!.fix_commit_count).toBeGreaterThanOrEqual(1);
    expect(hist.cochange_pairs.some((p) => p.cochange_count >= 3)).toBe(true);
    expect(collectGitHistoryIntelV1(repo, { runGitLog: () => ({ status: 1, stdout: "" }) }).commits_scanned).toBe(0);
    const truncHist = collectGitHistoryIntelV1(repo, { runGitLog: () => ({ status: 0, stdout: `\x1e${"a".repeat(40)}\x00partial`, truncated: true }) });
    expect(truncHist.truncated).toBe(true);
    expect(truncHist.commits_scanned).toBe(0);

    // Boundary rules loading (missing, corrupt, valid) + evaluation
    expect(loadBoundaryRulesV1(repo)).toEqual([]);
    writeFileSync(join(repo, ".ascout", "boundaries.json"), "{bad", "utf8");
    expect(loadBoundaryRulesV1(repo)).toEqual([]);
    writeFileSync(join(repo, ".ascout", "boundaries.json"), JSON.stringify({ rules: "bad" }), "utf8");
    expect(loadBoundaryRulesV1(repo)).toEqual([]);
    const validRules: ArchitecturalBoundaryRuleV1[] = [
      { id: "no-core-to-api", from_prefix: "src/core/", deny_to_prefix: "src/api/", reason: "Layer inversion" },
      { id: "no-core-to-api-2", from_prefix: "src/core/", deny_to_prefix: "src/api/" },
    ];
    writeFileSync(join(repo, ".ascout", "boundaries.json"), JSON.stringify({ rules: [validRules[0], validRules[1], { bad: true }] }), "utf8");
    expect(loadBoundaryRulesV1(repo)).toHaveLength(2);
    expect(evaluateArchitecturalBoundariesV1(graph, validRules)).toHaveLength(2);

    // Blast radius + context slice (HIGH via 2 boundary violations + dependents; CRITICAL via >5 violations)
    const impactA = analyzeChangeImpactV1(graph, ["src/core/db.ts", "src/core/sibling.ts"], {
      gitHistory: hist,
      boundaryRules: validRules,
    });
    expect(impactA.impacted_files).toContain("src/api/handler.ts");
    expect(impactA.impacted_files).toContain("src/api/consumer.ts");
    expect(impactA.impacted_tests).toContain("tests/db.test.ts");
    expect(impactA.impacted_public_exports).toContain("src/core/db.ts#queryDb");
    expect(impactA.unmodified_cochange_warnings.some((w) => w.coupled_file === "src/api/handler.ts")).toBe(true);
    expect(impactA.boundary_violations).toHaveLength(2);
    expect(impactA.blast_radius).toBe("HIGH");

    const criticalImpact = analyzeChangeImpactV1(graph, ["src/core/sibling.ts"], {
      boundaryRules: Array.from({ length: 6 }, (_, i) => ({ id: `r${i}`, from_prefix: "src/core/", deny_to_prefix: "src/api/" })),
    });
    expect(criticalImpact.blast_radius).toBe("CRITICAL");

    const impactB = analyzeChangeImpactV1(graph, ["src/api/handler.ts"], { gitHistory: hist });
    expect(impactB.unmodified_cochange_warnings.some((w) => w.coupled_file === "src/core/db.ts")).toBe(true);
    expect(analyzeChangeImpactV1(graph, ["db.sql"], { maxDepth: 0 }).impacted_files).toEqual([]);
    expect(analyzeChangeImpactV1(graph, ["src/core/db.ts"], { maxImpacted: 1 }).impacted_files).toHaveLength(1);

    const fullCtx = retrieveReviewContextV1(graph, ["src/core/db.ts", "src/api/handler.ts", "db.sql", "openapi.yaml"], {
      gitHistory: hist,
      boundaryRules: validRules,
    });
    expect(fullCtx.truncated).toBe(false);
    expect(fullCtx.symbol_definitions.length).toBeGreaterThan(0);
    expect(fullCtx.env_and_config_bindings.length).toBeGreaterThan(0);
    expect(fullCtx.api_and_schema_touchpoints.length).toBeGreaterThan(0);

    const budgetedCtx = retrieveReviewContextV1(graph, ["src/core/db.ts", "src/api/handler.ts"], { maxBytes: 900 });
    expect(budgetedCtx.truncated).toBe(true);
    expect(budgetedCtx.estimated_bytes).toBeLessThanOrEqual(900);

    const tightCtx = retrieveReviewContextV1(graph, ["src/core/db.ts", "src/api/handler.ts"], { maxBytes: 128 });
    expect(tightCtx.truncated).toBe(true);
    expect(tightCtx.blast_radius.impacted_files).toEqual([]);

    // Symlinked .ascout -> loadBoundaryRulesV1 fails closed cleanly
    rmSync(join(repo, ".ascout"), { recursive: true, force: true });
    symlinkSync(join(repo, "app"), join(repo, ".ascout"), process.platform === "win32" ? "junction" : "dir");
    expect(loadBoundaryRulesV1(repo)).toEqual([]);
  }, 60_000);
});
