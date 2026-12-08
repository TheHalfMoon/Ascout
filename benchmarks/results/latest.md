# Ascout Benchmark Results

- **Outcome:** `COMPLETE` (`BENCHMARK_ALL_PASSED`)
- **Corpus version:** `0.5.0`
- **Ascout version:** `0.5.0`
- **Source identity:** `5cb9b094940297121c6582788e988502f4b8cda2:fa4250912d58c5464ca1674b689d76bc872edadc340b816bd1a4e92c2d654b6e`
- **Total duration:** 36228ms
- **Environment:** peak RSS 160.8 MB, heap 17.4 MB, CPU 2313+4015 ms, scratch 610.6 KB (win32, `v24.19.0`)

| Track | Status | Cases Passed | Holdout | TP | FP | FN | TN | Precision | Recall | F1 | FPR | FNR | Duration |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| review | PASS | 31/31 | 10/10 | 25 | 0 | 0 | 6 | 1 | 1 | 1 | 0 | 0 | 19ms |
| security | PASS | 28/28 | 8/8 | 22 | 0 | 0 | 6 | 1 | 1 | 1 | 0 | 0 | 4340ms |
| evidence_integrity | PASS | 12/12 | 6/6 | 9 | 0 | 0 | 3 | 1 | 1 | 1 | 0 | 0 | 2396ms |
| claim_verify | PASS | 16/16 | 7/7 | 8 | 0 | 0 | 8 | 1 | 1 | 1 | 0 | 0 | 14884ms |
| release_readiness | PASS | 8/8 | 5/5 | 6 | 0 | 0 | 2 | 1 | 1 | 1 | 0 | 0 | 2174ms |

## Scalability & Sharded Determinism

- **Generated corpus:** 160 multi-language files (160 total scanned across 2 shards)
- **Throughput:** 112.4 files/s in 1424ms
- **Shard equivalence:** `true`

## Limitations

- Evaluated on seeded local synthetic corpora (including labeled holdout fixtures); measures deterministic engine regression fidelity rather than open-world recall or human review equivalence.
- Zero external AI inference, cloud telemetry, or live Playwright browser launches executed in this offline suite.
