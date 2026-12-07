import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Script } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";

import { canonicalAssuranceSha256V1 } from "../src/assurance/contracts/canonical-serialization.js";
import {
  CLAIM_PREDICATE_KINDS,
  loadClaimManifestV1,
  parseClaimManifestObjectV1,
} from "../src/assurance/verify/claim-verifier.js";
import {
  buildPlaywrightLaunchOptionsV1,
  resolveBrowserLaunchTargetV1,
} from "../src/browser/playwright-adapter.js";
import {
  attestEvidenceV1,
  evidenceManifestPathV1,
  listEvidenceManifestsV1,
  manifestBodyOfV1,
  recordEvidenceV1,
} from "../src/evidence/manifest.js";
import { AGENT_INTEGRATION_TARGETS } from "../src/integrations/scaffold.js";
import { ASCOUT_SESSION_COOKIE_NAME } from "../src/serve/auth.js";
import { startServeHttpServerV1 } from "../src/serve/server.js";
import {
  STUDIO_CSP_HEADER_VALUE,
  STUDIO_INDEX_HTML,
  STUDIO_JS,
} from "../src/serve/studio-ui.js";

const tempDirs: string[] = [];

function makeWave3GitRepo(prefix = "ascout-wave3-"): { readonly dir: string; readonly headSha: string } {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  const git = (args: readonly string[]) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q"]);
  git(["config", "user.name", "Ascout Wave3 Test"]);
  git(["config", "user.email", "wave3@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(dir, "README.md"), "# Ascout Wave 3 Fixture\n", "utf8");
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "studio-wave3-fixture", version: "0.1.0", license: "MIT" }, null, 2) + "\n",
    "utf8",
  );
  writeFileSync(
    join(dir, "package-lock.json"),
    JSON.stringify(
      {
        name: "studio-wave3-fixture",
        version: "0.1.0",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": { name: "studio-wave3-fixture", version: "0.1.0", license: "MIT" },
          "node_modules/lodash": {
            version: "4.17.21",
            license: "MIT",
          },
          "node_modules/event-stream": {
            version: "3.3.6",
            license: "MIT",
          },
        },
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "cli.ts"), "export const ok = true;\n", "utf8");
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial commit"]);
  const headSha = git(["rev-parse", "HEAD"]).trim();
  return { dir, headSha };
}

async function recordAttestedEvidence(dir: string): Promise<string> {
  const rec = await recordEvidenceV1(dir, {
    kind: "check",
    verdict: "PASS",
    exit_code: 0,
    summary: "attested studio check evidence",
    payload: { passed: true },
    created_at: "2026-02-01T00:00:05.000Z",
  });
  const att = await attestEvidenceV1(dir, rec.evidence_id, { storeInCas: true });
  const body = {
    ...manifestBodyOfV1(rec),
    attestation_sha256: att.attestation_sha256,
  };
  const updated = {
    ...body,
    manifest_sha256: canonicalAssuranceSha256V1(body),
  };
  writeFileSync(
    evidenceManifestPathV1(dir, rec.evidence_id),
    JSON.stringify(updated, null, 2) + "\n",
    "utf8",
  );
  return rec.evidence_id;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Wave 3 Ascout Studio API & Claim Parser", () => {
  it("parses valid and invalid in-memory claim manifests cleanly", () => {
    const { dir, headSha } = makeWave3GitRepo();
    const ok = parseClaimManifestObjectV1(dir, {
      version: 1,
      agent: "test-agent",
      strict_kinds: false,
      claims: [{ id: "c1", kind: "git_commit_verified", commit_sha: headSha }],
    });
    expect(ok.kind).toBe("ok");
    if (ok.kind === "ok") {
      expect(ok.manifest.agent).toBe("test-agent");
      expect(ok.manifest.strict_kinds).toBe(false);
    }

    const badVer = parseClaimManifestObjectV1(dir, { version: 2, claims: [] });
    expect(badVer.kind).toBe("error");

    const badKind = parseClaimManifestObjectV1(dir, {
      version: 1,
      claims: [{ kind: "made_up_predicate" }],
    });
    expect(badKind.kind).toBe("error");

    writeFileSync(
      join(dir, "claims-valid.json"),
      JSON.stringify({ version: 1, claims: [{ kind: "evidence_recorded" }] }),
      "utf8",
    );
    const loadedOk = loadClaimManifestV1(dir, "claims-valid.json");
    expect(loadedOk.kind).toBe("ok");

    writeFileSync(join(dir, "claims-bad.json"), JSON.stringify({ version: 2, claims: [] }), "utf8");
    const loadedErr = loadClaimManifestV1(dir, "claims-bad.json");
    expect(loadedErr.kind).toBe("error");
  }, 20_000);

  it("keeps client bundle free of syntax errors and inline style attributes for strict CSP", () => {
    expect(() => new Script(STUDIO_JS)).not.toThrow();
    expect(STUDIO_CSP_HEADER_VALUE).toContain("style-src 'self'");
    expect(STUDIO_INDEX_HTML).not.toMatch(/\sstyle\s*=/iu);
    expect(STUDIO_JS).not.toMatch(/\.style\.[a-zA-Z]+\s*=/u);
    expect(STUDIO_JS).not.toMatch(/setAttribute\(\s*["']style["']/u);
  });

  it("serves /api/overview attestation status, /api/sbom, and /api/capabilities", async () => {
    const { dir } = makeWave3GitRepo();
    await recordEvidenceV1(dir, {
      kind: "review",
      verdict: "FINDINGS",
      exit_code: 1,
      summary: "seeded studio review finding",
      payload: {
        findings: [
          { rule_id: "REV001", severity: "medium", path: "src/cli.ts", start_line: 1, message: "Sample review note" },
        ],
      },
      created_at: "2026-02-01T00:00:01.000Z",
    });

    const handle = await startServeHttpServerV1({ root: dir, allowExec: false, port: 0 });
    try {
      expect((await fetch(`${handle.origin}/api/sbom`)).status).toBe(401);
      expect((await fetch(`${handle.origin}/api/capabilities`)).status).toBe(401);

      const pairRes = await fetch(`${handle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: handle.auth.pairingCode }),
      });
      expect(pairRes.status).toBe(200);
      const cookie = (pairRes.headers.get("set-cookie") ?? "").split(";")[0]!;

      // Overview before attested manifest -> local_content_hash_only
      const ov1 = await (
        await fetch(`${handle.origin}/api/overview`, { headers: { Cookie: cookie } })
      ).json() as { attested_count: number; provenance_tier: string; evidence_count: number };
      expect(ov1.attested_count).toBe(0);
      expect(ov1.provenance_tier).toBe("local_content_hash_only");

      // Attest a manifest -> dsse_attested
      await recordAttestedEvidence(dir);
      const ov2 = await (
        await fetch(`${handle.origin}/api/overview`, { headers: { Cookie: cookie } })
      ).json() as { attested_count: number; provenance_tier: string; evidence_count: number };
      expect(ov2.attested_count).toBe(1);
      expect(ov2.provenance_tier).toBe("dsse_attested");
      expect(ov2.evidence_count).toBe(2);

      // /api/sbom
      const sbomRes = await fetch(`${handle.origin}/api/sbom`, { headers: { Cookie: cookie } });
      expect(sbomRes.status).toBe(200);
      const sbomBody = (await sbomRes.json()) as {
        sbom: { bomFormat: string; components: Array<{ name: string; version: string }> };
        offline_advisories: Array<{ advisory: { id: string } }>;
      };
      expect(sbomBody.sbom.bomFormat).toBe("CycloneDX");
      expect(sbomBody.sbom.components.some((c) => c.name === "event-stream")).toBe(true);
      expect(sbomBody.offline_advisories.some((a) => a.advisory.id === "GHSA-mh6f-8j2x-4483")).toBe(true);

      // /api/capabilities
      const capRes = await fetch(`${handle.origin}/api/capabilities`, { headers: { Cookie: cookie } });
      expect(capRes.status).toBe(200);
      const capBody = (await capRes.json()) as {
        claim_predicate_kinds: string[];
        claim_classifications: string[];
        review_rules: string;
        security_rules: string;
        agent_integrations: string[];
      };
      expect(capBody.claim_predicate_kinds).toEqual([...CLAIM_PREDICATE_KINDS]);
      expect(capBody.claim_predicate_kinds.length).toBe(24);
      expect(capBody.claim_classifications.length).toBe(6);
      expect(capBody.review_rules).toBe("REV001-REV018");
      expect(capBody.security_rules).toBe("SEC001-SEC023");
      expect(capBody.agent_integrations).toEqual([...AGENT_INTEGRATION_TARGETS]);
    } finally {
      await handle.close();
    }
  }, 180_000);

  it("returns sanitized 500 when /api/sbom generator errors", async () => {
    const { dir } = makeWave3GitRepo();
    const errHandle = await startServeHttpServerV1({
      root: dir,
      allowExec: false,
      port: 0,
      computeSbom: () => ({ kind: "error", exit_code: 2, message: `sbom read failed at ${dir}` }),
    });
    try {
      const p = await fetch(`${errHandle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: errHandle.auth.pairingCode }),
      });
      const ck = (p.headers.get("set-cookie") ?? "").split(";")[0]!;
      const sbomErr = await fetch(`${errHandle.origin}/api/sbom`, { headers: { Cookie: ck } });
      expect(sbomErr.status).toBe(500);
      const errBody = (await sbomErr.json()) as { code: string; message: string };
      expect(errBody.code).toBe("SBOM_ERROR");
      expect(errBody.message).not.toContain(dir);
    } finally {
      await errHandle.close();
    }
  }, 60_000);

  it("enforces auth, CSRF, schema guards, and read-only claim verification on POST /api/verify", async () => {
    const { dir, headSha } = makeWave3GitRepo();
    const recorded = await recordEvidenceV1(dir, {
      kind: "browser",
      verdict: "PASS",
      exit_code: 0,
      summary: "seeded passing browser check for claim verify",
      payload: { passed: true },
      created_at: "2026-02-01T00:00:01.000Z",
    });

    const handle = await startServeHttpServerV1({ root: dir, allowExec: false, port: 0 });
    try {
      expect((await fetch(`${handle.origin}/api/verify`, { method: "POST" })).status).toBe(401);

      const pairRes = await fetch(`${handle.origin}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: handle.auth.pairingCode }),
      });
      expect(pairRes.status).toBe(200);
      const pairJson = (await pairRes.json()) as { csrf_token: string };
      const cookie = (pairRes.headers.get("set-cookie") ?? "").split(";")[0]!;

      // HTTP method / Content-Type / CSRF / validation errors
      expect(
        (await fetch(`${handle.origin}/api/verify`, { headers: { Cookie: cookie } })).status,
      ).toBe(405);
      expect(
        (
          await fetch(`${handle.origin}/api/verify`, {
            method: "POST",
            headers: { Cookie: cookie, "X-Ascout-Csrf": pairJson.csrf_token },
            body: "{}",
          })
        ).status,
      ).toBe(415);
      expect(
        (
          await fetch(`${handle.origin}/api/verify`, {
            method: "POST",
            headers: {
              Cookie: cookie,
              "Content-Type": "application/json",
              "X-Ascout-Csrf": "wrong-csrf",
            },
            body: JSON.stringify({ version: 1, claims: [] }),
          })
        ).status,
      ).toBe(403);
      const badManifestRes = await fetch(`${handle.origin}/api/verify`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
          "X-Ascout-Csrf": pairJson.csrf_token,
        },
        body: JSON.stringify({ version: 1, claims: [{ kind: "unsupported_custom_kind" }] }),
      });
      expect(badManifestRes.status).toBe(400);

      // Valid read-only verify across VERIFIED, REFUTED, INSUFFICIENT_EVIDENCE, UNSUPPORTED_CLAIM
      const beforeCount = listEvidenceManifestsV1(dir).manifests.length;
      const verifyRes = await fetch(`${handle.origin}/api/verify`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          "Content-Type": "application/json",
          "X-Ascout-Csrf": pairJson.csrf_token,
        },
        body: JSON.stringify({
          version: 1,
          strict_kinds: false,
          claims: [
            { id: "c-commit-ok", kind: "git_commit_verified", commit_sha: headSha },
            { id: "c-commit-bad", kind: "git_commit_verified", commit_sha: "0000000000000000000000000000000000000000" },
            { id: "c-tests-missing", kind: "tests_passed" },
            { id: "c-ev-ok", kind: "evidence_recorded", kinds: ["browser"], evidence_id: recorded.evidence_id },
            { id: "c-unsupported", kind: "made_up_predicate" },
          ],
        }),
      });
      expect(verifyRes.status).toBe(200);
      const verifyReport = (await verifyRes.json()) as {
        predicates: Array<{ id: string; classification: string }>;
      };
      const clsById = new Map(verifyReport.predicates.map((p) => [p.id, p.classification]));
      expect(clsById.get("c-commit-ok")).toBe("VERIFIED");
      expect(clsById.get("c-commit-bad")).toBe("REFUTED");
      expect(clsById.get("c-tests-missing")).toBe("INSUFFICIENT_EVIDENCE");
      expect(clsById.get("c-ev-ok")).toBe("VERIFIED");
      expect(clsById.get("c-unsupported")).toBe("UNSUPPORTED_CLAIM");
      // Read-only guarantee: Studio /api/verify MUST NOT write new manifests
      expect(listEvidenceManifestsV1(dir).manifests.length).toBe(beforeCount);
    } finally {
      await handle.close();
    }
  }, 120_000);
});

describe("Wave 3 Live Sandboxed Browser E2E", () => {
  it("exercises Studio theme, nav tabs, SBOM filter, findings pills, capabilities, and Claim Verifier with 0 CSP/console errors", async () => {
    const target = resolveBrowserLaunchTargetV1();
    const { chromium } = await import("playwright");
    const { dir } = makeWave3GitRepo("ascout-wave3-e2e-");

    await recordEvidenceV1(dir, {
      kind: "security",
      verdict: "FINDINGS",
      exit_code: 1,
      summary: "wave3 e2e security finding",
      payload: {
        findings: [
          { rule_id: "SEC001", severity: "high", path: "src/cli.ts", start_line: 1, message: "Dynamic eval hazard" },
          { rule_id: "SEC002", severity: "low", path: "src/cli.ts", start_line: 1, message: "Advisory note" },
        ],
      },
      created_at: "2026-02-01T00:00:01.000Z",
    });
    await recordAttestedEvidence(dir);

    const browser = await chromium.launch({
      ...buildPlaywrightLaunchOptionsV1(target, { headless: true }),
      args: ["--disable-dev-shm-usage", "--disable-gpu"],
    });
    const handle = await startServeHttpServerV1({ root: dir, allowExec: false, port: 0 });
    try {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        page.setDefaultTimeout(60_000);
        const pageErrors: string[] = [];
        const consoleErrors: string[] = [];
        page.on("pageerror", (e) => pageErrors.push(e.message));
        page.on("console", (msg) => {
          if (msg.type() === "error") {
            consoleErrors.push(msg.text());
          }
        });

        await page.goto(handle.origin);
        await page.waitForSelector("#pair-code-input");

        // Pair via UI form
        await page.fill("#pair-code-input", handle.auth.pairingCode);
        await page.click("#pair-submit-btn");
        await page.waitForSelector("#sbom-card");
        await page.waitForSelector("#claims-card");
        await page.waitForSelector("#capabilities-card");

        // HttpOnly session cookie stays invisible to JS
        expect(await page.evaluate(() => document.cookie)).not.toContain(ASCOUT_SESSION_COOKIE_NAME);

        // Theme toggle switches data-theme cleanly without inline style CSP errors
        const initialTheme = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
        await page.click("#theme-toggle-btn");
        const toggledTheme = await page.evaluate(() => document.documentElement.getAttribute("data-theme"));
        expect(toggledTheme).not.toBe(initialTheme);
        await page.click("#theme-toggle-btn");

        // Section nav tabs isolate sections and restore all
        await page.click("#nav-tab-sbom");
        expect(await page.locator("#overview-card.section-hidden").count()).toBe(1);
        expect(await page.locator("#sbom-card.section-hidden").count()).toBe(0);
        await page.click("#nav-tab-all");
        expect(await page.locator("#overview-card.section-hidden").count()).toBe(0);

        // SBOM table shows offline OSV advisory and filters by package name
        expect(await page.textContent("#sbom-card")).toContain("GHSA-mh6f-8j2x-4483");
        await page.fill("#sbom-search-input", "lodash");
        expect(await page.textContent("#sbom-table-container")).toContain("4.17.21");
        expect(await page.textContent("#sbom-table-container")).not.toContain("event-stream");

        // Findings severity pill toggles filter cleanly
        await page.click("#findings-pill-high");
        expect(await page.textContent("#findings-table-container")).toContain("SEC001");
        expect(await page.textContent("#findings-table-container")).not.toContain("SEC002");
        await page.click("#findings-pill-high");
        expect(await page.textContent("#findings-table-container")).toContain("SEC002");

        // Evidence filters + DSSE badge
        expect(await page.textContent("#evidence-card")).toContain("DSSE");
        await page.selectOption("#evidence-kind-filter", "check");
        expect(await page.textContent("#evidence-table-container")).toContain("attested studio check evidence");
        await page.selectOption("#evidence-kind-filter", "all");

        // Capabilities matrix shows rule sets & targets
        const capText = await page.textContent("#capabilities-card");
        expect(capText).toContain("REV001-REV018");
        expect(capText).toContain("SEC001-SEC023");
        expect(capText).toContain("antigravity");

        // Interactive Agent Claim Verifier: sample manifest -> VERIFIED
        await page.click("#claim-preset-btn");
        await page.click("#claims-verify-btn");
        await page.waitForFunction(() =>
          (document.getElementById("claims-result-container")?.textContent ?? "").includes("VERIFIED"),
        );

        // Append predicate template via #claims-add-predicate-btn
        await page.selectOption("#claim-kind-select", "evidence_recorded");
        await page.click("#claims-add-predicate-btn");
        expect(await page.inputValue("#claims-json-input")).toContain("claim-3");

        // Non-strict manifest renders UNSUPPORTED_CLAIM classification
        await page.fill(
          "#claims-json-input",
          JSON.stringify({
            version: 1,
            strict_kinds: false,
            claims: [{ id: "custom-x", kind: "unknown_predicate" }],
          }),
        );
        await page.click("#claims-verify-btn");
        await page.waitForFunction(() =>
          (document.getElementById("claims-result-container")?.textContent ?? "").includes("UNSUPPORTED_CLAIM"),
        );

        // Malformed JSON shows clean inline error without page crash
        await page.fill("#claims-json-input", "{bad-json");
        await page.click("#claims-verify-btn");
        await page.waitForFunction(() =>
          (document.getElementById("claims-error")?.textContent ?? "").includes("Invalid JSON"),
        );

        expect(consoleErrors).toEqual([]);
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    } finally {
      await handle.close();
      await browser.close();
    }
  }, 360_000);
});
