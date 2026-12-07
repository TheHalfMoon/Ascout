import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";

import type { EvidenceManifestV1 } from "./manifest.js";

export const IN_TOTO_STATEMENT_TYPE_V1 = "https://in-toto.io/Statement/v1" as const;
export const SLSA_PROVENANCE_PREDICATE_TYPE_V1 = "https://slsa.dev/provenance/v1" as const;
export const ASCOUT_EVIDENCE_PREDICATE_TYPE_V1 = "https://ascout.dev/attestation/evidence/v1" as const;
export const DSSE_PAYLOAD_TYPE_IN_TOTO = "application/vnd.in-toto+json" as const;
export const SIGSTORE_BUNDLE_MEDIA_TYPE_V03 = "application/vnd.dev.sigstore.bundle.v0.3+json" as const;

export const EVIDENCE_TRUST_TIERS_V1 = [
  "UNSIGNED",
  "INTEGRITY_ONLY_EPHEMERAL_KEY",
  "LOCAL_PINNED_KEY",
  "ORG_TRUSTED_KEY",
  "SIGSTORE_VERIFIED",
] as const;

export type EvidenceTrustTierV1 = (typeof EVIDENCE_TRUST_TIERS_V1)[number];

export interface InTotoSubjectV1 {
  readonly name: string;
  readonly digest: { readonly sha256: string };
}

export interface InTotoStatementV1 {
  readonly _type: typeof IN_TOTO_STATEMENT_TYPE_V1;
  readonly subject: readonly InTotoSubjectV1[];
  readonly predicateType: string;
  readonly predicate: Readonly<Record<string, unknown>>;
}

export interface DsseSignatureEntryV1 {
  readonly keyid: string;
  readonly sig: string;
}

export interface DsseEnvelopeV1 {
  readonly payloadType: string;
  readonly payload: string;
  readonly signatures: readonly DsseSignatureEntryV1[];
}

export interface SigstoreBundleV03V1 {
  readonly mediaType: typeof SIGSTORE_BUNDLE_MEDIA_TYPE_V03;
  readonly verificationMaterial: Readonly<{
    readonly publicKey: Readonly<{ readonly hint: string }>;
  }>;
  readonly dsseEnvelope: DsseEnvelopeV1;
}

export interface Ed25519KeyPairV1 {
  readonly keyId: string;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
}

export interface TrustedVerificationKeyV1 {
  readonly publicKeyPem: string;
  readonly trustTier: Exclude<EvidenceTrustTierV1, "UNSIGNED">;
  readonly keyId?: string;
}

export interface DsseVerificationResultV1 {
  readonly verified: boolean;
  readonly trust_tier: EvidenceTrustTierV1;
  readonly matched_key_id: string | null;
  readonly reason_code:
    | "SIGNATURE_VERIFIED"
    | "UNSIGNED_ENVELOPE"
    | "MALFORMED_ENVELOPE"
    | "NO_TRUSTED_SIGNATURE";
  readonly reason: string;
  readonly payload_sha256: string | null;
  readonly statement: InTotoStatementV1 | null;
}

const TRUST_TIER_RANK: Readonly<Record<EvidenceTrustTierV1, number>> = {
  UNSIGNED: 0,
  INTEGRITY_ONLY_EPHEMERAL_KEY: 1,
  LOCAL_PINNED_KEY: 2,
  ORG_TRUSTED_KEY: 3,
  SIGSTORE_VERIFIED: 4,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeStrictBase64(value: string): Buffer | null {
  if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(value)) {
    return null;
  }
  return Buffer.from(value, "base64");
}

function parseInTotoStatement(bytes: Buffer): InTotoStatementV1 | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  if (
    !isPlainRecord(parsed) ||
    parsed._type !== IN_TOTO_STATEMENT_TYPE_V1 ||
    !Array.isArray(parsed.subject) ||
    typeof parsed.predicateType !== "string" ||
    !isPlainRecord(parsed.predicate)
  ) {
    return null;
  }
  const hasValidSubjects = parsed.subject.every(
    (s) =>
      isPlainRecord(s) &&
      typeof s.name === "string" &&
      isPlainRecord(s.digest) &&
      typeof s.digest.sha256 === "string",
  );
  if (!hasValidSubjects) {
    return null;
  }
  return parsed as unknown as InTotoStatementV1;
}

/** Computes canonical DSSE v1.0 Pre-Authentication Encoding (PAE). */
export function dssePaeV1(payloadType: string, payloadBytes: Uint8Array): Buffer {
  const typeBytes = Buffer.from(payloadType, "utf8");
  const header = Buffer.from(
    `DSSEv1 ${typeBytes.byteLength} ${payloadType} ${payloadBytes.byteLength} `,
    "utf8",
  );
  return Buffer.concat([header, Buffer.from(payloadBytes)]);
}

/** Derives a 16-hex key identifier from an SPKI PEM public key. */
export function keyIdForPublicKeyPemV1(publicKeyPem: string): string {
  const spki = createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return createHash("sha256").update(spki).digest("hex").slice(0, 16);
}

/** Generates a local Ed25519 key pair using Node built-in cryptography. */
export function generateEd25519KeyPairV1(): Ed25519KeyPairV1 {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    keyId: keyIdForPublicKeyPemV1(publicKey),
    publicKeyPem: publicKey,
    privateKeyPem: privateKey,
  };
}

function subjectsForManifest(manifest: EvidenceManifestV1): readonly InTotoSubjectV1[] {
  const subjects: InTotoSubjectV1[] = [
    { name: `manifest:${manifest.evidence_id}.json`, digest: { sha256: manifest.manifest_sha256 } },
    { name: `payload:${manifest.evidence_id}`, digest: { sha256: manifest.payload_sha256 } },
  ];
  for (const artifact of manifest.artifacts) {
    subjects.push({ name: `artifact:${artifact.role}`, digest: { sha256: artifact.sha256 } });
  }
  return subjects;
}

/** Builds an in-toto Statement v1 binding an Ascout evidence manifest to immutable digests. */
export function buildInTotoEvidenceStatementV1(
  manifest: EvidenceManifestV1,
  options: { readonly builderId?: string; readonly nonce?: string; readonly worktreePathHash?: string } = {},
): InTotoStatementV1 {
  const predicate: Record<string, unknown> = {
    evidence_id: manifest.evidence_id,
    kind: manifest.kind,
    ascout_version: manifest.ascout_version,
    created_at: manifest.created_at,
    verdict: manifest.verdict,
    exit_code: manifest.exit_code,
    source: manifest.source,
    parent_manifest_sha256: manifest.parent_manifest_sha256,
    integrity_scope: manifest.integrity_scope,
    builder_id: options.builderId ?? `https://ascout.dev/cli/v${manifest.ascout_version}`,
  };
  if (options.nonce !== undefined) predicate.nonce = options.nonce;
  if (options.worktreePathHash !== undefined) predicate.worktree_path_hash = options.worktreePathHash;
  return {
    _type: IN_TOTO_STATEMENT_TYPE_V1,
    subject: subjectsForManifest(manifest),
    predicateType: ASCOUT_EVIDENCE_PREDICATE_TYPE_V1,
    predicate,
  };
}

/** Builds a SLSA Provenance v1.0 in-toto Statement for executed Ascout verification commands. */
export function buildSlsaProvenanceStatementV1(
  manifest: EvidenceManifestV1,
  details: { readonly buildType: string; readonly command?: readonly string[]; readonly builderId?: string },
): InTotoStatementV1 {
  return {
    _type: IN_TOTO_STATEMENT_TYPE_V1,
    subject: subjectsForManifest(manifest),
    predicateType: SLSA_PROVENANCE_PREDICATE_TYPE_V1,
    predicate: {
      buildDefinition: {
        buildType: details.buildType,
        externalParameters: {
          kind: manifest.kind,
          source: manifest.source,
          ...(details.command === undefined ? {} : { command: [...details.command] }),
        },
        resolvedDependencies: [
          {
            uri: `git+local@${manifest.source.head_sha ?? "unborn"}`,
            digest: { sha256: manifest.manifest_sha256 },
          },
        ],
      },
      runDetails: {
        builder: {
          id: details.builderId ?? `https://ascout.dev/builder/v${manifest.ascout_version}`,
        },
        metadata: {
          invocationId: manifest.evidence_id,
          startedOn: manifest.created_at,
          finishedOn: manifest.created_at,
        },
      },
    },
  };
}

/** Signs raw payload bytes into a DSSE v1.0 envelope using Ed25519 PAE. */
export function signDsseEnvelopeV1(
  payloadType: string,
  payloadBytes: Uint8Array,
  privateKeyPem: string,
  keyId?: string,
): DsseEnvelopeV1 {
  if (payloadType.trim().length === 0) {
    throw new TypeError("payloadType must be a non-empty string.");
  }
  const privKey = createPrivateKey(privateKeyPem);
  const pubPem = createPublicKey(privKey).export({ type: "spki", format: "pem" }).toString("utf8");
  const resolvedKeyId = keyId ?? keyIdForPublicKeyPemV1(pubPem);
  const pae = dssePaeV1(payloadType, payloadBytes);
  const signature = sign(null, pae, privKey);
  return {
    payloadType,
    payload: Buffer.from(payloadBytes).toString("base64"),
    signatures: [{ keyid: resolvedKeyId, sig: signature.toString("base64") }],
  };
}

/** Verifies a DSSE v1.0 envelope fail-closed against caller-supplied public keys and classifies trust tier. */
export function verifyDsseEnvelopeV1(
  envelope: unknown,
  trustedKeys: readonly TrustedVerificationKeyV1[],
): DsseVerificationResultV1 {
  if (
    !isPlainRecord(envelope) ||
    typeof envelope.payloadType !== "string" ||
    envelope.payloadType.trim().length === 0 ||
    typeof envelope.payload !== "string" ||
    !Array.isArray(envelope.signatures)
  ) {
    return {
      verified: false,
      trust_tier: "UNSIGNED",
      matched_key_id: null,
      reason_code: "MALFORMED_ENVELOPE",
      reason: "DSSE envelope structure is invalid.",
      payload_sha256: null,
      statement: null,
    };
  }
  const payloadBytes = decodeStrictBase64(envelope.payload);
  if (payloadBytes === null) {
    return {
      verified: false,
      trust_tier: "UNSIGNED",
      matched_key_id: null,
      reason_code: "MALFORMED_ENVELOPE",
      reason: "DSSE payload is not valid base64.",
      payload_sha256: null,
      statement: null,
    };
  }
  const payloadSha = createHash("sha256").update(payloadBytes).digest("hex");
  const statement = parseInTotoStatement(payloadBytes);

  if (envelope.signatures.length === 0) {
    return {
      verified: false,
      trust_tier: "UNSIGNED",
      matched_key_id: null,
      reason_code: "UNSIGNED_ENVELOPE",
      reason: "DSSE envelope carries zero signatures.",
      payload_sha256: payloadSha,
      statement,
    };
  }

  const pae = dssePaeV1(envelope.payloadType, payloadBytes);
  let bestTier: EvidenceTrustTierV1 = "UNSIGNED";
  let matchedKeyId: string | null = null;

  for (const sigEntry of envelope.signatures) {
    if (!isPlainRecord(sigEntry) || typeof sigEntry.keyid !== "string" || typeof sigEntry.sig !== "string") {
      return {
        verified: false,
        trust_tier: "UNSIGNED",
        matched_key_id: null,
        reason_code: "MALFORMED_ENVELOPE",
        reason: "DSSE signature entry must include string keyid and sig.",
        payload_sha256: payloadSha,
        statement,
      };
    }
    const sigBytes = decodeStrictBase64(sigEntry.sig);
    if (sigBytes === null) {
      return {
        verified: false,
        trust_tier: "UNSIGNED",
        matched_key_id: null,
        reason_code: "MALFORMED_ENVELOPE",
        reason: "DSSE signature entry is not valid base64.",
        payload_sha256: payloadSha,
        statement,
      };
    }

    for (const candidate of trustedKeys) {
      let derivedId: string;
      let pubKey: ReturnType<typeof createPublicKey>;
      try {
        pubKey = createPublicKey(candidate.publicKeyPem);
        derivedId = candidate.keyId ?? keyIdForPublicKeyPemV1(candidate.publicKeyPem);
      } catch {
        continue;
      }
      if (sigEntry.keyid.length > 0 && sigEntry.keyid !== derivedId) {
        continue;
      }
      let sigOk = false;
      try {
        sigOk = verify(null, pae, pubKey, sigBytes);
      } catch {
        sigOk = false;
      }
      if (sigOk && TRUST_TIER_RANK[candidate.trustTier] > TRUST_TIER_RANK[bestTier]) {
        bestTier = candidate.trustTier;
        matchedKeyId = derivedId;
      }
    }
  }

  if (matchedKeyId === null) {
    return {
      verified: false,
      trust_tier: "UNSIGNED",
      matched_key_id: null,
      reason_code: "NO_TRUSTED_SIGNATURE",
      reason: "No DSSE signature verified against the supplied trusted keys.",
      payload_sha256: payloadSha,
      statement,
    };
  }

  return {
    verified: true,
    trust_tier: bestTier,
    matched_key_id: matchedKeyId,
    reason_code: "SIGNATURE_VERIFIED",
    reason: `DSSE signature verified cleanly (trust_tier=${bestTier}, keyId=${matchedKeyId}).`,
    payload_sha256: payloadSha,
    statement,
  };
}

/** Wraps a signed DSSE envelope into a Sigstore Bundle v0.3 JSON interchange structure. */
export function wrapSigstoreBundleV03V1(
  envelope: DsseEnvelopeV1,
  publicKeyPem: string,
  keyHint?: string,
): SigstoreBundleV03V1 {
  return {
    mediaType: SIGSTORE_BUNDLE_MEDIA_TYPE_V03,
    verificationMaterial: {
      publicKey: {
        hint: keyHint ?? keyIdForPublicKeyPemV1(publicKeyPem),
      },
    },
    dsseEnvelope: envelope,
  };
}

/** Verifies a Sigstore Bundle v0.3 JSON interchange structure offline against trusted public keys. */
export function verifySigstoreBundleV03V1(
  bundle: unknown,
  trustedKeys: readonly TrustedVerificationKeyV1[],
): DsseVerificationResultV1 {
  if (
    !isPlainRecord(bundle) ||
    bundle.mediaType !== SIGSTORE_BUNDLE_MEDIA_TYPE_V03 ||
    !isPlainRecord(bundle.verificationMaterial) ||
    !isPlainRecord(bundle.verificationMaterial.publicKey) ||
    typeof bundle.verificationMaterial.publicKey.hint !== "string" ||
    bundle.verificationMaterial.publicKey.hint.trim().length === 0 ||
    bundle.dsseEnvelope === undefined
  ) {
    return {
      verified: false,
      trust_tier: "UNSIGNED",
      matched_key_id: null,
      reason_code: "MALFORMED_ENVELOPE",
      reason: "Sigstore v0.3 bundle structure is invalid.",
      payload_sha256: null,
      statement: null,
    };
  }
  return verifyDsseEnvelopeV1(bundle.dsseEnvelope, trustedKeys);
}
