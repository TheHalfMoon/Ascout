# Ascout Benchmark Results

- **Outcome:** `COMPLETE` (`BENCHMARK_ALL_PASSED`)
- **Ascout version:** `0.3.2`
- **Source identity:** `cbf4a5917ebf6f7b5a688a8a59dabf085a8979e6:794efee0581a79e924046ac4e99d720495a4f57f92d06f10276a2462f301a70a`
- **Total duration:** 45878ms

| Track | Status | Cases Passed | TP | FP | FN | TN | Precision | Recall | Duration |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| review | PASS | 3/3 | 2 | 0 | 0 | 1 | 1 | 1 | 4ms |
| security | PASS | 2/2 | 1 | 0 | 0 | 1 | 1 | 1 | 5831ms |
| evidence_integrity | PASS | 3/3 | 2 | 0 | 0 | 1 | 1 | 1 | 2681ms |
| claim_verify | PASS | 3/3 | 1 | 0 | 0 | 2 | 1 | 1 | 12989ms |
| release_readiness | PASS | 3/3 | 2 | 0 | 0 | 1 | 1 | 1 | 16739ms |

## Limitations

- Evaluated on seeded local synthetic corpora; measures deterministic engine regression fidelity rather than open-world recall or human review equivalence.
- Zero external AI inference, cloud telemetry, or live Playwright browser launches executed in this offline suite.
