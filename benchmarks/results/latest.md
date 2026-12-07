# Ascout Benchmark Results

- **Outcome:** `COMPLETE` (`BENCHMARK_ALL_PASSED`)
- **Ascout version:** `0.4.0`
- **Source identity:** `07ac8774a8057af92ed4290d1a25582709e02b16:7c1857e15cf031cd02b4481fd84cad8ba71b9222577a51ee432304710f7fc437`
- **Total duration:** 35444ms
- **Environment:** peak RSS 141 MB (win32, `v24.19.0`)

| Track | Status | Cases Passed | Holdout | TP | FP | FN | TN | Precision | Recall | FPR | FNR | Duration |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| review | PASS | 19/19 | 4/4 | 16 | 0 | 0 | 3 | 1 | 1 | 0 | 0 | 15ms |
| security | PASS | 21/21 | 4/4 | 18 | 0 | 0 | 3 | 1 | 1 | 0 | 0 | 15637ms |
| evidence_integrity | PASS | 7/7 | 2/2 | 6 | 0 | 0 | 1 | 1 | 1 | 0 | 0 | 204ms |
| claim_verify | PASS | 8/8 | 3/3 | 3 | 0 | 0 | 5 | 1 | 1 | 0 | 0 | 7543ms |
| release_readiness | PASS | 6/6 | 3/3 | 5 | 0 | 0 | 1 | 1 | 1 | 0 | 0 | 1979ms |

## Limitations

- Evaluated on seeded local synthetic corpora (including labeled holdout fixtures); measures deterministic engine regression fidelity rather than open-world recall or human review equivalence.
- Zero external AI inference, cloud telemetry, or live Playwright browser launches executed in this offline suite.

