# Ascout Benchmark Results

- **Outcome:** `COMPLETE` (`BENCHMARK_ALL_PASSED`)
- **Corpus version:** `0.5.0`
- **Ascout version:** `0.4.0`
- **Source identity:** `c52dc1fb89697257f269eb61da07d11ed9ba0b52:766c252c96d6ef4e04393939f20619748ea22b1349a9f5bcf28506ec7a692e6a`
- **Total duration:** 155748ms
- **Environment:** peak RSS 114.2 MB, heap 13.6 MB, CPU 3516+8438 ms, scratch 610.6 KB (win32, `v24.19.0`)

| Track | Status | Cases Passed | Holdout | TP | FP | FN | TN | Precision | Recall | F1 | FPR | FNR | Duration |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| review | PASS | 31/31 | 10/10 | 25 | 0 | 0 | 6 | 1 | 1 | 1 | 0 | 0 | 128ms |
| security | PASS | 28/28 | 8/8 | 22 | 0 | 0 | 6 | 1 | 1 | 1 | 0 | 0 | 11096ms |
| evidence_integrity | PASS | 12/12 | 6/6 | 9 | 0 | 0 | 3 | 1 | 1 | 1 | 0 | 0 | 2246ms |
| claim_verify | PASS | 16/16 | 7/7 | 8 | 0 | 0 | 8 | 1 | 1 | 1 | 0 | 0 | 47597ms |
| release_readiness | PASS | 8/8 | 5/5 | 6 | 0 | 0 | 2 | 1 | 1 | 1 | 0 | 0 | 16297ms |

## Scalability & Sharded Determinism

- **Generated corpus:** 160 multi-language files (160 total scanned across 2 shards)
- **Throughput:** 18.6 files/s in 8594ms
- **Shard equivalence:** `true`

## Limitations

- Evaluated on seeded local synthetic corpora (including labeled holdout fixtures); measures deterministic engine regression fidelity rather than open-world recall or human review equivalence.
- Zero external AI inference, cloud telemetry, or live Playwright browser launches executed in this offline suite.
