// Release-candidate qualification: install the packed tarball into a temporary global prefix,
// run the CLI through npm's own shim, check real exit codes, then uninstall and check it's gone.
// Usage: node .github/scripts/rc-qualify.mjs <tarball> <result.json>
// Exits 0 only if every check passes. Every check's outcome goes in <result.json>.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [tarballArg, resultPath] = process.argv.slice(2);
if (!tarballArg || !resultPath) {
  console.error("usage: rc-qualify.mjs <tarball> <result.json>");
  process.exit(2);
}
const tarball = resolve(tarballArg);
const windows = process.platform === "win32";
const root = realpathSync(mkdtempSync(join(tmpdir(), "ascout-rc-")));
const prefix = join(root, "prefix");
mkdirSync(prefix);
const checks = [];

// Fixed argument lists only. Dispatches through cmd.exe /d /c on Windows for .cmd shims without shell: true.
function run(command, args, options = {}) {
  const useCmd = windows && options.shell !== false && (command === "npm" || /\.(?:cmd|bat)$/iu.test(command));
  const execCmd = useCmd ? (process.env.ComSpec ?? "cmd.exe") : command;
  const execArgs = useCmd ? ["/d", "/c", command, ...args] : args;
  const result = spawnSync(execCmd, execArgs, { encoding: "utf8", timeout: 300_000, windowsHide: true, ...options, shell: false });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error?.message ?? null };
}

function check(name, pass, detail) {
  checks.push({ name, pass: Boolean(pass), detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${name}${pass ? "" : `: ${JSON.stringify(detail).slice(0, 600)}`}`);
}

function json(text) {
  try { return JSON.parse(text); } catch { return null; }
}

const install = run("npm", ["install", "--global", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", tarball]);
check("npm install --global from the tarball", install.status === 0, { status: install.status, stderr: install.stderr.slice(-800) });

const packageDir = windows ? join(prefix, "node_modules", "@thehalfmoon", "ascout") : join(prefix, "lib", "node_modules", "@thehalfmoon", "ascout");
const shim = windows ? join(prefix, "ascout.cmd") : join(prefix, "bin", "ascout");
check("shim and package exist", existsSync(shim) && existsSync(join(packageDir, "dist", "cli.js")), { shim, packageDir });

const outside = join(root, "outside");
mkdirSync(outside);
const usage = run(shim, [], { cwd: outside });
check("no command: usage, exit 2", usage.status === 2 && usage.stderr.includes("Usage:"), usage);

const securityOutside = run(shim, ["security", "--format", "json"], { cwd: outside, env: { ...process.env, ASCOUT_GITLEAKS_PATH: "" } });
check("security outside a repository: exit 4, JSON exit_code 4", securityOutside.status === 4 && json(securityOutside.stdout)?.exit_code === 4, securityOutside);

const reviewOutside = run(shim, ["review"], { cwd: outside });
check("review outside a repository: exit 2", reviewOutside.status === 2, reviewOutside);

const repo = join(root, "repo");
mkdirSync(repo);
const git = (...args) => run("git", args, { cwd: repo, shell: false });
git("init", "-q");
git("config", "user.name", "rc");
git("config", "user.email", "rc@example.invalid");
git("config", "commit.gpgsign", "false");
writeFileSync(join(repo, "a.txt"), "a\n");
git("add", ".");
git("commit", "-qm", "base");
writeFileSync(join(repo, "a.txt"), "a\nb\n");

const pkgVer = json(readFileSync(join(packageDir, "package.json"), "utf8"))?.version;
const verOut = run(shim, ["--version"], { cwd: outside });
check("--version matches installed package.json version", verOut.status === 0 && verOut.stdout.trim() === pkgVer, { status: verOut.status, stdout: verOut.stdout, pkgVer });

const review = run(shim, ["review", "--format", "json"], { cwd: repo });
const reviewJson = json(review.stdout);
check("review of a changed tree: exit 4, outcome INCOMPLETE (deterministic_review)", review.status === 4 && reviewJson?.kind === "deterministic_review" && reviewJson?.outcome === "INCOMPLETE", review);

const doctor = run(shim, ["doctor", "--format", "json"], { cwd: repo });
check("doctor --format json: exit 0, kind doctor", doctor.status === 0 && json(doctor.stdout)?.kind === "doctor", doctor);

const plan = run(shim, ["test", "--plan", "--format", "json"], { cwd: repo });
check("test --plan: exit 0, a non-assurance plan", plan.status === 0 && plan.stdout.includes("NON_ASSURANCE_PLAN"), plan);

const secClean = run(shim, ["security", "--format", "json"], { cwd: repo, env: { ...process.env, ASCOUT_GITLEAKS_PATH: "" } });
check("security in clean repo: exit 4, 0 findings", secClean.status === 4 && json(secClean.stdout)?.counts?.total === 0, secClean);

mkdirSync(join(repo, "src"), { recursive: true });
const rfSync = ["readFile", "Sync"].join("");
writeFileSync(join(repo, "src", "probe.ts"), `import { ${rfSync} } from "node:fs";\nexport const p = (req: any) => ${rfSync}(req.query.f);\n`);
const secProbe = run(shim, ["security", "--format", "json"], { cwd: repo, env: { ...process.env, ASCOUT_GITLEAKS_PATH: "" } });
rmSync(join(repo, "src", "probe.ts"), { force: true });
check("security detects SEC015 path traversal sink (exit 1)", secProbe.status === 1 && (json(secProbe.stdout)?.findings ?? []).some((f) => f.rule_id === "SEC015"), secProbe);

const transmuteFn = ["std::mem::", "transmute::<u32, f32>"].join("");
const certsFn = ["danger_accept_", "invalid_certs"].join("");
writeFileSync(join(repo, "src", "probe.rs"), `pub fn cast(x: u32) -> f32 { ${transmuteFn}(x) }\npub fn tls(b: Req) -> Req { b.${certsFn}(true) }\n`);
const revProbe = run(shim, ["review", "--format", "json"], { cwd: repo });
rmSync(join(repo, "src"), { recursive: true, force: true });
const revFindings = json(revProbe.stdout)?.findings ?? [];
check(
  "review detects Rust REV009 (exit 1) and REV012",
  revProbe.status === 1 && revFindings.some((f) => f.rule_id === "REV009") && revFindings.some((f) => f.rule_id === "REV012"),
  revProbe,
);

const evList = run(shim, ["evidence", "list", "--format", "json"], { cwd: repo });
check("evidence list --format json: exit 0", evList.status === 0, evList);

const relOut = run(shim, ["release", "--format", "json"], { cwd: repo });
check("release in fresh repo: exit 4, INCOMPLETE", relOut.status === 4 && json(relOut.stdout)?.verdict === "INCOMPLETE", relOut);

writeFileSync(join(repo, "claims.json"), `${JSON.stringify({ version: 1, claims: [{ id: "c1", kind: "files_changed", paths: ["a.txt"] }] })}\n`);
const verClaims = run(shim, ["verify", "--claims", "claims.json", "--format", "json"], { cwd: repo });
rmSync(join(repo, "claims.json"), { force: true });
const verJson = json(verClaims.stdout);
check(
  "verify --claims files_changed: exit 0, VERIFIED with environment binding",
  verClaims.status === 0 && verJson?.verdict === "VERIFIED" && verJson?.environment?.platform === process.platform,
  verClaims,
);

const mcp = run(shim, ["mcp"], { cwd: repo, input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n` });
const tools = json(mcp.stdout.split("\n")[0] ?? "")?.result?.tools?.map((tool) => tool.name) ?? [];
// Exactly these 8 read-only tools (E8, E11a, PR 10). Nothing that runs `check`, `test`, or `init`.
const MCP_TOOLS = ["ascout_review", "ascout_security", "ascout_doctor", "ascout_test_plan", "ascout_policy", "ascout_last_check", "ascout_evidence", "ascout_release"];
check("mcp: exactly the eight read-only tools, exit 0 when stdin closes", mcp.status === 0 && JSON.stringify(tools) === JSON.stringify(MCP_TOOLS), { status: mcp.status, tools, stderr: mcp.stderr });

// C1: the dependency-free publish entry point runs straight from the installed package, with no
// other packages, and refuses missing configuration with exit 2 before any network call.
const publishCli = join(packageDir, "dist", "github", "publish-cli.js");
const publish = run(process.execPath, [publishCli, "bundle.json"], { cwd: outside, shell: false, env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" } });
check("publish-cli: runs from the package and refuses missing configuration with exit 2", existsSync(publishCli) && publish.status === 2 && publish.stderr.includes("GITHUB_REPOSITORY"), { status: publish.status, stderr: publish.stderr.slice(0, 300) });

// The App-mode template never installs: it extracts the tarball and runs the entry point with no
// node_modules in or around the extracted package. Prove that exact shape. The tarball is copied into
// the work folder and tar gets only relative names, because on Windows runners the workspace and the
// temp folder sit on different drives, and Git's GNU tar reads "C:" as a remote host.
const bare = join(root, "bare");
mkdirSync(bare);
copyFileSync(tarball, join(root, "candidate.tgz"));
const extract = run("tar", ["-xzf", "candidate.tgz", "-C", "bare"], { cwd: root, shell: false });
const barePublishCli = join(bare, "package", "dist", "github", "publish-cli.js");
const bareNodeModules = [root, bare, join(bare, "package")].some((folder) => existsSync(join(folder, "node_modules")));
const barePublish = run(process.execPath, [barePublishCli, "bundle.json"], { cwd: outside, shell: false, env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" } });
check("publish-cli: runs from the bare extracted tarball with no node_modules in or around it, and refuses missing configuration with exit 2", extract.status === 0 && !bareNodeModules && barePublish.status === 2 && barePublish.stderr.includes("GITHUB_REPOSITORY"), { extract: extract.status, extractStderr: (extract.stderr ?? "").slice(0, 300), bareNodeModules, status: barePublish.status, stderr: (barePublish.stderr ?? "").slice(0, 300) });

const uninstall = run("npm", ["uninstall", "--global", "--prefix", prefix, "@thehalfmoon/ascout"]);
const shimDir = windows ? prefix : join(prefix, "bin");
const leftovers = existsSync(shimDir) ? readdirSync(shimDir).filter((name) => name.toLowerCase().startsWith("ascout")) : [];
check("npm uninstall removes the package and shim", uninstall.status === 0 && !existsSync(packageDir) && !existsSync(shim) && leftovers.length === 0, { status: uninstall.status, leftovers });

const passed = checks.every((entry) => entry.pass);
writeFileSync(resultPath, `${JSON.stringify({ platform: process.platform, arch: process.arch, node: process.version, tarball, passed, checks }, null, 2)}\n`);
process.exit(passed ? 0 : 1);
