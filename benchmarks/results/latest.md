# Ascout Benchmark Results

- **Outcome:** `COMPLETE` (`BENCHMARK_ALL_PASSED`)
- **Corpus version:** `0.5.0`
- **Ascout version:** `0.4.0`
- **Source identity:** `cb136b30b6d284c07ad44f666e720814fcfc2ac7:ae297cdce22ccb3e5e3974897f9387a3bfb18dc1c8711066dcde68d201796e5d`
- **Total duration:** 25362ms
- **Environment:** peak RSS 144.9 MB, heap 15.9 MB, CPU 2015+3125 ms, scratch 611.4 KB (win32, `v24.19.0`)

| Track | Status | Cases Passed | Holdout | TP | FP | FN | TN | Precision | Recall | F1 | FPR | FNR | Duration |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| review | PASS | 31/31 | 10/10 | 25 | 0 | 0 | 6 | 1 | 1 | 1 | 0 | 0 | 16ms |
| security | PASS | 28/28 | 8/8 | 22 | 0 | 0 | 6 | 1 | 1 | 1 | 0 | 0 | 1743ms |
| evidence_integrity | PASS | 12/12 | 6/6 | 9 | 0 | 0 | 3 | 1 | 1 | 1 | 0 | 0 | 350ms |
| claim_verify | PASS | 16/16 | 7/7 | 8 | 0 | 0 | 8 | 1 | 1 | 1 | 0 | 0 | 9228ms |
| release_readiness | PASS | 8/8 | 5/5 | 6 | 0 | 0 | 2 | 1 | 1 | 1 | 0 | 0 | 2244ms |

## Scalability & Sharded Determinism

- **Generated corpus:** 160 multi-language files (160 total scanned across 2 shards)
- **Throughput:** 120 files/s in 1333ms
- **Shard equivalence:** `true`

## Limitations

- Evaluated on seeded local synthetic corpora (including labeled holdout fixtures); measures deterministic engine regression fidelity rather than open-world recall or human review equivalence.
- Zero external AI inference, cloud telemetry, or live Playwright browser launches executed in this offline suite.
