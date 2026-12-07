# EGM Deep Source Architecture Investigation for Ascout (v0.5 Program)

**Date:** 2026-12-07
**Scope:** Independent Google EGM engineering evaluation of mature open-source verification, code-intelligence, supply-chain security, provenance, and agent accountability architectures relative to Ascout's constitutional constraints (Apache-2.0 core, local-first, zero mandatory cloud APIs or paid inference, cross-platform Windows/macOS/Linux/WSL, zero native C++/Rust addon build fragility).

---

## 1. Comparative Project Matrix

| Project / Framework | License | Core Architecture & Strengths | Limitations / Portability Risks | EGM Decision for Ascout |
| --- | --- | --- | --- | --- |
| **in-toto (Statement v1)** | Apache-2.0 | Standard `subject[]` digest + typed `predicate` binding for software attestations. | Envelope & signing handled by DSSE layer. | **Adopt natively (pure TS)** — canonical statement wrapper in `src/evidence/provenance.ts`. |
| **DSSE v1.0** | Apache-2.0 | Pre-Authentication Encoding (`DSSEv1 <len> <type> <len> <body>`) preventing signature ambiguity across payload types. | Key trust must be explicitly modeled; self-signed !== identity proof. | **Adopt natively (`node:crypto` Ed25519)** + strict `EVIDENCE_TRUST_TIERS_V1` disclosure. |
| **SLSA Provenance v1.0** | Apache-2.0 | `buildDefinition` + `runDetails` command/builder provenance schema. | Online CI OIDC not always available locally. | **Adopt schema natively** for signed build/execution provenance statements. |
| **Sigstore & Cosign** | Apache-2.0 | Bundle v0.3 JSON interchange (`dsseEnvelope` + verification material). | Keyless Fulcio/Rekor requires online OIDC and public transparency logs (leaks metadata for private repos). | **Emit & verify Sigstore Bundle v0.3 format natively**; keep keyless Rekor strictly opt-in / CI-side. |
| **Tree-sitter (`web-tree-sitter`)** | MIT | Error-tolerant CSTs + queries across JS/TS/Python/Rust in pure WASM. | Minor-version WASM ABI drift + 30–50 MB bloat if bundling unused grammars. | **Adopt linear CST/structural parser patterns natively now**; isolate WASM grammar loading as optional/pinned. |
| **ast-grep** | MIT | Structural pattern matching across languages. | `@ast-grep/napi` ships native `.node` binaries (Windows EDR/AV friction); `@ast-grep/wasm` adds heavy bundle weight. | **Reject for mandatory core**; adopt structural AST checks directly in TypeScript. |
| **Semgrep** | **LGPL-2.1** + proprietary rules license | Mature multi-language taint & pattern engine. | **Incompatible license** for Apache-2.0 embedding; OCaml/Python binary drops native Windows support. | **Explicitly Reject** (license + platform incompatibility); ingest SARIF outputs only. |
| **CodeQL** | **Proprietary / GitHub Terms** | Whole-program relational dataflow queries. | Proprietary license; multi-GB DB builds; incompatible with local-first OSS CLI. | **Explicitly Reject**; ingest SARIF 2.1.0 outputs only. |
| **Gitleaks** | MIT | 4-stage pipeline: literal prefilter -> regex -> Shannon entropy -> fingerprinted allowlists. | External Go binary redistribution + SHA-256 platform pinning overhead. | **Keep pinned opt-in binary (`ASCOUT_GITLEAKS_PATH`)** + strengthen native TS `SEC008`/`SEC009` parity. |
| **OSV-Scanner** | Apache-2.0 | Multi-ecosystem lockfile parsing to Package URLs (PURLs) + OSV v1.6 semver range matching. | Default online `api.osv.dev` queries leak dependency manifests off-host. | **Adopt offline PURL parsers + OSV v1.6 range matcher natively** (local DB + built-in catalog, network opt-in only). |
| **Syft** | Apache-2.0 | Lockfile/filesystem inventory to CycloneDX 1.5/SPDX JSON SBOMs. | Heavy Go binary distribution (~50+ MB per OS). | **Adopt native CycloneDX 1.5 JSON SBOM generator** + SPDX license policy auditor directly in TS. |
| **Trivy & Grype** | Apache-2.0 | Comprehensive container/vuln scanners emitting SARIF 2.1.0 & CycloneDX VEX. | Multi-hundred-MB vulnerability DB sync and OS binary distribution. | **Ingest SARIF/CycloneDX outputs cleanly** rather than bundling heavy Go binaries. |
| **OpenSSF Scorecard** | Apache-2.0 | Deterministic repository & CI workflow security checks (pinned SHAs, least-privilege `permissions:`, workflow injection). | API-backed repo checks (branch protection/contributors) require GitHub tokens. | **Adopt offline deterministic CI/Docker/repo subset natively** (`SEC010`–`SEC012`, `SEC022`). |
| **Conftest & Open Policy Agent** | Apache-2.0 | Declarative Rego policy checks over JSON/YAML configs & manifests. | Compiling `.rego` requires external `opa` CLI binary. | **Adopt built-in pure-TS declarative JSON/YAML policy gate** (zero external toolchain). |
| **Provenance & Agent Evaluation Frameworks** | Various | Binding assertions/claims to immutable subjects, separating unverified claims from refuted claims, holdout isolation. | Many LLM eval suites rely on subjective LLM-as-judge grading. | **Adopt deterministic AST + execution cross-checks + labeled holdout tracks** (`AscoutBench` v0.4+). |

---

## 2. Core Architectural Principles Adopted in `0.5.0`

1. **Zero Native Addons / Zero New Production Bloat:** All provenance signing (Ed25519 + DSSE PAE + in-toto Statement v1), structural code analysis (`REV013`–`REV018`, `extractRustTestLineRangesV1`), PURL/lockfile parsing (`package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `requirements*.txt`), CycloneDX 1.5 SBOM emission, OSV range matching, and BiDi/Trojan-Source security rules (`SEC021`–`SEC023`) run on Node.js built-ins (`node:crypto`, `node:fs`, `node:path`) and pure Apache-2.0 TypeScript.
2. **Explicit Trust-Tier Accounting:** Cryptographic signatures are NEVER allowed to misrepresent self-signed integrity as third-party identity. Every verified envelope reports its exact tier: `UNSIGNED` < `INTEGRITY_ONLY_EPHEMERAL_KEY` < `LOCAL_PINNED_KEY` < `ORG_TRUSTED_KEY` < `SIGSTORE_VERIFIED`.
3. **Fail-Closed Untrusted Input Boundaries:** All external bundles, claim manifests, lockfiles, and repository configs are treated as untrusted inputs with strict byte bounds, containment checks, and no dynamic code evaluation.
4. **Honest Classification Over Speculative Attribution:** Agent accountability findings report concrete, line-anchored observable defects (empty/tautological/skipped tests, production stubs, disabled gates, unbacked benchmarks, stale/tampered/narrow evidence) without claiming knowledge of agent intent.
