# Ascout Benchmark Results

- **Outcome:** `COMPLETE` (`BENCHMARK_ALL_PASSED`)
- **Ascout version:** `0.4.0`
- **Source identity:** `9f72c1c4fa5272f6359c9872bfdabc8d63b0e319:f538e13867cb2318123f8f116337067e999baf5b86f04f4667c17d2495986703`
- **Total duration:** 25510ms
- **Environment:** peak RSS 163 MB (win32, `v24.19.0`)

| Track | Status | Cases Passed | Holdout | TP | FP | FN | TN | Precision | Recall | FPR | FNR | Duration |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| review | PASS | 19/19 | 4/4 | 16 | 0 | 0 | 3 | 1 | 1 | 0 | 0 | 5ms |
| security | PASS | 21/21 | 4/4 | 18 | 0 | 0 | 3 | 1 | 1 | 0 | 0 | 9764ms |
| evidence_integrity | PASS | 7/7 | 2/2 | 6 | 0 | 0 | 1 | 1 | 1 | 0 | 0 | 203ms |
| claim_verify | PASS | 8/8 | 3/3 | 3 | 0 | 0 | 5 | 1 | 1 | 0 | 0 | 7295ms |
| release_readiness | PASS | 6/6 | 3/3 | 5 | 0 | 0 | 1 | 1 | 1 | 0 | 0 | 1709ms |

## Limitations

- Evaluated on seeded local synthetic corpora (including labeled holdout fixtures); measures deterministic engine regression fidelity rather than open-world recall or human review equivalence.
- Zero external AI inference, cloud telemetry, or live Playwright browser launches executed in this offline suite.
