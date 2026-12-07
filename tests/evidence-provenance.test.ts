import { generateKeyPairSync } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { canonicalAssuranceSha256V1 } from "../src/assurance/contracts/canonical-serialization.js";
import { parseEvidenceSubcommandArgsV1, runEvidenceCommandV1 } from "../src/evidence/cli-command.js";
import {
  attestEvidenceV1,
  manifestBodyOfV1,
  migrateEvidenceStoreV1,
  parseEvidenceManifestV1,
  recordEvidenceV1,
  verifyEvidenceAttestationV1,
} from "../src/evidence/manifest.js";
import {
  DSSE_PAYLOAD_TYPE_IN_TOTO,
  IN_TOTO_STATEMENT_TYPE_V1,
  SLSA_PROVENANCE_PREDICATE_TYPE_V1,
  buildInTotoEvidenceStatementV1,
  buildSlsaProvenanceStatementV1,
  dssePaeV1,
  generateEd25519KeyPairV1,
  keyIdForPublicKeyPemV1,
  signDsseEnvelopeV1,
  verifyDsseEnvelopeV1,
  verifySigstoreBundleV03V1,
  wrapSigstoreBundleV03V1,
} from "../src/evidence/provenance.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function makeGitRepo(prefix = "ascout-prov-"): string {
  const repo = makeTempDir(prefix);
  execFileSync("git", ["init", "-q"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Ascout Test"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo, stdio: "ignore" });
  writeFileSync(join(repo, "app.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "."], { cwd: repo, stdio: "ignore" });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo, stdio: "ignore" });
  return repo;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

describe("evidence provenance, DSSE/in-toto/Sigstore signing, and store migration", () => {
  it("computes PAE, signs DSSE/Sigstore envelopes, and enforces fail-closed trust tiers", () => {
    const pae = dssePaeV1(DSSE_PAYLOAD_TYPE_IN_TOTO, Buffer.from("abc", "utf8"));
    expect(pae.toString("utf8")).toBe(`DSSEv1 ${Buffer.byteLength(DSSE_PAYLOAD_TYPE_IN_TOTO)} ${DSSE_PAYLOAD_TYPE_IN_TOTO} 3 abc`);

    const kp1 = generateEd25519KeyPairV1();
    const kp2 = generateEd25519KeyPairV1();
    expect(keyIdForPublicKeyPemV1(kp1.publicKeyPem)).toBe(kp1.keyId);

    expect(() => signDsseEnvelopeV1("   ", Buffer.from("x"), kp1.privateKeyPem)).toThrow("payloadType");

    const rawStatement = Buffer.from(
      JSON.stringify({
        _type: IN_TOTO_STATEMENT_TYPE_V1,
        subject: [{ name: "file.txt", digest: { sha256: "a".repeat(64) } }],
        predicateType: "https://example.invalid/pred/v1",
        predicate: { ok: true },
      }),
      "utf8",
    );
    const signed = signDsseEnvelopeV1(DSSE_PAYLOAD_TYPE_IN_TOTO, rawStatement, kp1.privateKeyPem);
    expect(signed.signatures[0]!.keyid).toBe(kp1.keyId);

    // Trust tier classification respects highest matching trusted key
    const verifiedRes = verifyDsseEnvelopeV1(signed, [
      { publicKeyPem: "not-a-pem", trustTier: "SIGSTORE_VERIFIED" },
      { publicKeyPem: kp2.publicKeyPem, trustTier: "ORG_TRUSTED_KEY" },
      { publicKeyPem: kp1.publicKeyPem, trustTier: "ORG_TRUSTED_KEY", keyId: kp1.keyId },
      { publicKeyPem: kp1.publicKeyPem, trustTier: "LOCAL_PINNED_KEY" },
    ]);
    expect(verifiedRes.verified).toBe(true);
    expect(verifiedRes.trust_tier).toBe("ORG_TRUSTED_KEY");
    expect(verifiedRes.matched_key_id).toBe(kp1.keyId);
    expect(verifiedRes.statement?._type).toBe(IN_TOTO_STATEMENT_TYPE_V1);

    const wrongObjEnv = signDsseEnvelopeV1("application/json", Buffer.from(JSON.stringify({ ok: 1 }), "utf8"), kp1.privateKeyPem);
    expect(verifyDsseEnvelopeV1(wrongObjEnv, [{ publicKeyPem: kp1.publicKeyPem, trustTier: "LOCAL_PINNED_KEY" }]).statement).toBeNull();

    // Untrusted key fails closed
    expect(verifyDsseEnvelopeV1(signed, [{ publicKeyPem: kp2.publicKeyPem, trustTier: "ORG_TRUSTED_KEY" }])).toMatchObject({
      verified: false,
      trust_tier: "UNSIGNED",
      reason_code: "NO_TRUSTED_SIGNATURE",
    });

    // Malformed & unsigned envelopes fail closed
    expect(verifyDsseEnvelopeV1(null, [])).toMatchObject({ verified: false, reason_code: "MALFORMED_ENVELOPE" });
    expect(verifyDsseEnvelopeV1({ payloadType: "x", payload: "bad!", signatures: [] }, [])).toMatchObject({
      verified: false,
      reason_code: "MALFORMED_ENVELOPE",
    });
    expect(verifyDsseEnvelopeV1({ ...signed, signatures: [] }, [])).toMatchObject({
      verified: false,
      reason_code: "UNSIGNED_ENVELOPE",
    });
    expect(verifyDsseEnvelopeV1({ ...signed, signatures: [123] }, [])).toMatchObject({
      verified: false,
      reason_code: "MALFORMED_ENVELOPE",
    });
    expect(verifyDsseEnvelopeV1({ ...signed, signatures: [{ keyid: kp1.keyId, sig: "bad!" }] }, [])).toMatchObject({
      verified: false,
      reason_code: "MALFORMED_ENVELOPE",
    });

    // Empty keyid matches trusted key, and non-in-toto / bad-subject JSON sets statement = null
    const plainBytes = Buffer.from(JSON.stringify({ _type: IN_TOTO_STATEMENT_TYPE_V1, subject: [{}], predicateType: "p", predicate: {} }));
    const plainEnv = signDsseEnvelopeV1("application/json", plainBytes, kp1.privateKeyPem, "");
    const plainVerified = verifyDsseEnvelopeV1(plainEnv, [{ publicKeyPem: kp1.publicKeyPem, trustTier: "INTEGRITY_ONLY_EPHEMERAL_KEY" }]);
    expect(plainVerified.verified).toBe(true);
    expect(plainVerified.statement).toBeNull();
    expect(plainVerified.trust_tier).toBe("INTEGRITY_ONLY_EPHEMERAL_KEY");

    const nonJsonEnv = signDsseEnvelopeV1("text/plain", Buffer.from("not json", "utf8"), kp1.privateKeyPem);
    expect(verifyDsseEnvelopeV1(nonJsonEnv, [{ publicKeyPem: kp1.publicKeyPem, trustTier: "LOCAL_PINNED_KEY" }]).statement).toBeNull();

    // Sigstore v0.3 bundle wrap + verify (and missing hint fails closed)
    const bundle = wrapSigstoreBundleV03V1(signed, kp1.publicKeyPem);
    expect(verifySigstoreBundleV03V1(bundle, [{ publicKeyPem: kp1.publicKeyPem, trustTier: "SIGSTORE_VERIFIED" }])).toMatchObject({
      verified: true,
      trust_tier: "SIGSTORE_VERIFIED",
    });
    expect(verifySigstoreBundleV03V1({ bad: true }, [])).toMatchObject({
      verified: false,
      reason_code: "MALFORMED_ENVELOPE",
    });
    const x25519Keys = generateKeyPairSync("x25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    expect(
      verifyDsseEnvelopeV1(signed, [{ publicKeyPem: x25519Keys.publicKey, trustTier: "LOCAL_PINNED_KEY", keyId: kp1.keyId }]),
    ).toMatchObject({ verified: false, reason_code: "NO_TRUSTED_SIGNATURE" });
    const badBundleNoHint = {
      ...bundle,
      verificationMaterial: { publicKey: { hint: "" } },
    };
    expect(
      verifySigstoreBundleV03V1(badBundleNoHint, [{ publicKeyPem: kp1.publicKeyPem, trustTier: "SIGSTORE_VERIFIED" }]),
    ).toMatchObject({
      verified: false,
      reason_code: "MALFORMED_ENVELOPE",
    });
  });

  it("attests manifests with DSSE/Sigstore/SLSA, checks binding, and supports store migration + CLI", async () => {
    const repo = makeGitRepo();
    const worktreePathHash = canonicalAssuranceSha256V1(repo);
    const ev = await recordEvidenceV1(repo, {
      kind: "check",
      verdict: "PASS",
      exit_code: 0,
      summary: "initial check",
      payload: { ok: true },
      artifacts: [{ role: "log", media_type: "text/plain", content: "all ok" }],
      nonce: "nonce-1234",
      session_id: "sess-1",
      seq: 1,
      worktree_path_hash: worktreePathHash,
    });

    expect(ev.nonce).toBe("nonce-1234");
    expect(parseEvidenceManifestV1(JSON.stringify({ ...ev, nonce: "" }))).toBeNull();
    expect(parseEvidenceManifestV1(JSON.stringify({ ...ev, session_id: "" }))).toBeNull();
    expect(parseEvidenceManifestV1(JSON.stringify({ ...ev, seq: -1 }))).toBeNull();
    expect(parseEvidenceManifestV1(JSON.stringify({ ...ev, worktree_path_hash: "bad" }))).toBeNull();
    expect(parseEvidenceManifestV1(JSON.stringify({ ...ev, attestation_sha256: "bad" }))).toBeNull();
    expect(parseEvidenceManifestV1(JSON.stringify({ ...ev, unknown_key: 1 }))).toBeNull();
    const withAttSha = parseEvidenceManifestV1(JSON.stringify({ ...ev, attestation_sha256: "b".repeat(64) }))!;
    expect(manifestBodyOfV1(withAttSha).attestation_sha256).toBe("b".repeat(64));

    const inTotoStmt = buildInTotoEvidenceStatementV1(ev, { builderId: "custom-builder", nonce: "nonce-1234" });
    expect(inTotoStmt.subject.length).toBe(3);
    const slsaStmt = buildSlsaProvenanceStatementV1(
      { ...ev, source: { ...ev.source, head_sha: null } },
      { buildType: "https://ascout.dev/test" },
    );
    expect(slsaStmt.predicateType).toBe(SLSA_PROVENANCE_PREDICATE_TYPE_V1);

    // Attest with ephemeral key + SLSA
    const ephAtt = await attestEvidenceV1(repo, ev.evidence_id, {
      statementKind: "slsa",
      buildCommand: ["vitest"],
      builderId: "ci-runner",
    });
    expect(ephAtt.trust_tier).toBe("INTEGRITY_ONLY_EPHEMERAL_KEY");
    expect(
      verifyEvidenceAttestationV1(repo, ev.evidence_id, ephAtt.attestation, [
        { publicKeyPem: ephAtt.public_key_pem, trustTier: "INTEGRITY_ONLY_EPHEMERAL_KEY" },
      ]),
    ).toMatchObject({ verified: true, trust_tier: "INTEGRITY_ONLY_EPHEMERAL_KEY" });

    // Attest with caller pinned key + Sigstore Bundle + CAS storage + nonce verification
    const kp = generateEd25519KeyPairV1();
    const pinnedAtt = await attestEvidenceV1(repo, ev.evidence_id, {
      privateKeyPem: kp.privateKeyPem,
      keyTrustTier: "LOCAL_PINNED_KEY",
      format: "sigstore-bundle",
      storeInCas: true,
    });
    expect(pinnedAtt.trust_tier).toBe("LOCAL_PINNED_KEY");
    expect(
      verifyEvidenceAttestationV1(
        repo,
        ev.evidence_id,
        pinnedAtt.attestation,
        [{ publicKeyPem: kp.publicKeyPem, trustTier: "LOCAL_PINNED_KEY" }],
        { expectedNonce: "nonce-1234" },
      ),
    ).toMatchObject({ verified: true, trust_tier: "LOCAL_PINNED_KEY", reason_code: "ATTESTATION_VERIFIED" });

    // Nonce mismatch, non-statement DSSE, and subject mismatch fail cleanly
    expect(
      verifyEvidenceAttestationV1(
        repo,
        ev.evidence_id,
        pinnedAtt.attestation,
        [{ publicKeyPem: kp.publicKeyPem, trustTier: "LOCAL_PINNED_KEY" }],
        { expectedNonce: "wrong-nonce" },
      ),
    ).toMatchObject({ verified: false, reason_code: "SUBJECT_OR_NONCE_MISMATCH" });

    const nonStmt = signDsseEnvelopeV1("text/plain", Buffer.from("plain"), kp.privateKeyPem);
    expect(
      verifyEvidenceAttestationV1(repo, ev.evidence_id, nonStmt, [{ publicKeyPem: kp.publicKeyPem, trustTier: "LOCAL_PINNED_KEY" }]),
    ).toMatchObject({ verified: false, reason_code: "MISSING_IN_TOTO_STATEMENT" });

    const otherEv = await recordEvidenceV1(repo, {
      kind: "review",
      verdict: "COMPLETE",
      exit_code: 0,
      summary: "second",
      payload: { clean: true },
    });
    const slsaBareAtt = await attestEvidenceV1(repo, otherEv.evidence_id, { statementKind: "slsa" });
    expect(slsaBareAtt.trust_tier).toBe("INTEGRITY_ONLY_EPHEMERAL_KEY");
    const customEvAtt = await attestEvidenceV1(repo, otherEv.evidence_id, {
      builderId: "custom-builder",
      storeInCas: false,
    });
    expect(customEvAtt.trust_tier).toBe("INTEGRITY_ONLY_EPHEMERAL_KEY");
    const wrongSubjectAtt = await attestEvidenceV1(repo, otherEv.evidence_id, {
      privateKeyPem: kp.privateKeyPem,
      nonce: "n2",
    });
    expect(
      verifyEvidenceAttestationV1(repo, ev.evidence_id, wrongSubjectAtt.attestation, [
        { publicKeyPem: kp.publicKeyPem, trustTier: "LOCAL_PINNED_KEY" },
      ]),
    ).toMatchObject({ verified: false, reason_code: "SUBJECT_OR_NONCE_MISMATCH" });
    expect(
      verifyEvidenceAttestationV1(repo, otherEv.evidence_id, wrongSubjectAtt.attestation, []),
    ).toMatchObject({ verified: false, reason_code: "NO_TRUSTED_SIGNATURE" });

    // CLI parsing & execution for attest + migrate
    const keyFile = join(repo, "signing.pem");
    const outFile = join(repo, "att.bundle.json");
    writeFileSync(keyFile, kp.privateKeyPem, "utf8");

    expect(() => parseEvidenceSubcommandArgsV1([])).toThrow();
    expect(() => parseEvidenceSubcommandArgsV1(["list", "--out", "x.json"])).toThrow();
    expect(() => parseEvidenceSubcommandArgsV1(["attest", "a", "b"])).toThrow();
    expect(() => parseEvidenceSubcommandArgsV1(["attest", "all"])).toThrow();
    expect(() => parseEvidenceSubcommandArgsV1(["attest", "--envelope", "bogus"])).toThrow();
    expect(() => parseEvidenceSubcommandArgsV1(["attest", "--key"])).toThrow();
    expect(() => parseEvidenceSubcommandArgsV1(["list", "--envelope", "dsse"])).toThrow();
    expect(() => parseEvidenceSubcommandArgsV1(["list", "--key", keyFile])).toThrow();
    expect(() => parseEvidenceSubcommandArgsV1(["list", "--apply"])).toThrow();
    expect(() => parseEvidenceSubcommandArgsV1(["migrate", "extra"])).toThrow();

    const stdOut: string[] = [];
    const stdErr: string[] = [];
    const io = {
      writeStdout: (s: string) => stdOut.push(s),
      writeStderr: (s: string) => stdErr.push(s),
    };

    expect(
      await runEvidenceCommandV1(
        repo,
        parseEvidenceSubcommandArgsV1(["attest", ev.evidence_id, "--envelope", "sigstore-bundle", "--key", keyFile, "--out", outFile, "--format", "json"]),
        io,
      ),
    ).toBe(0);
    expect(JSON.parse(stdOut.join("")).format).toBe("sigstore-bundle");
    expect(JSON.parse(readFileSync(outFile, "utf8")).mediaType).toContain("sigstore.bundle");

    expect(await runEvidenceCommandV1(repo, parseEvidenceSubcommandArgsV1(["attest"]), io)).toBe(0);
    expect(stdErr.join("")).toContain("trust_tier=INTEGRITY_ONLY_EPHEMERAL_KEY");

    await expect(
      runEvidenceCommandV1(repo, parseEvidenceSubcommandArgsV1(["attest", "--key", join(repo, "missing.pem")]), io),
    ).rejects.toThrow("Unable to read private key file");

    // Migrate dry-run and apply with leftover temp file + corrupt manifest
    mkdirSync(join(repo, ".ascout", "evidence"), { recursive: true });
    writeFileSync(join(repo, ".ascout", "evidence", ".tmp-stale"), "tmp", "utf8");
    expect(await migrateEvidenceStoreV1(repo, { dryRun: true })).toMatchObject({
      checked: 2,
      current: 2,
      needs_migration: 0,
      dry_run: true,
      removed_temp_files: ["evidence/.tmp-stale"],
    });
    stdOut.length = 0;
    stdErr.length = 0;
    expect(await runEvidenceCommandV1(repo, parseEvidenceSubcommandArgsV1(["migrate", "--apply", "--format", "json"]), io)).toBe(0);
    expect(JSON.parse(stdOut.join("")).dry_run).toBe(false);

    writeFileSync(join(repo, ".ascout", "evidence", "corrupt.json"), "{bad", "utf8");
    expect(await runEvidenceCommandV1(repo, parseEvidenceSubcommandArgsV1(["migrate"]), io)).toBe(1);
    expect(stdErr.join("")).toContain("corrupt=1");
    await expect(attestEvidenceV1(repo, "all")).rejects.toThrow("requires a single evidence id");
    expect(verifyEvidenceAttestationV1(repo, "all", {}, [])).toMatchObject({
      verified: false,
      reason_code: "MANIFEST_NOT_VERIFIED",
    });
    await expect(attestEvidenceV1(repo, "missing-id")).rejects.toThrow("Refusing to attest");
    expect(verifyEvidenceAttestationV1(repo, "missing-id", {}, [])).toMatchObject({
      verified: false,
      reason_code: "MANIFEST_NOT_VERIFIED",
    });
  }, 60_000);
});
