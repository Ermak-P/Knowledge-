# Thin Harness migration baseline — 2026-12-04

Requested implementation branch: `tdd`. Immutable comparison commit: `be2819071e36c1f6b41403066c7b0dee5cc77fcb`. The exact deployed revision of each archive was not recorded.

| Session | Engineering status / stage | Root turn seconds | Children | Input tokens | Output tokens | Cache read tokens | Fingerprint calls / ms |
|---|---|---:|---:|---:|---:|---:|---:|
| acaa758d | blocked / planning (invalid criterion) | 89.29 | 1 | 22300 | 2385 | 71261 | 2 / 6138 |
| 88d7790a | blocked / red-compile-repair (recovery budget) | 679.75 | 7 | 116352 | 19472 | 823572 | 14 / 40481 |
| 0f38f23e | blocked / planning (workspace changed) | 126.37 | 2 | 35857 | 3173 | 100186 | 4 / 12039 |

Source: three provided ZIP archives; root turn/start to turn/end, all root and child assistant/message and assistant/attempt usage fields summed. Provider token fields may overlap; these are observed counters, not billing totals. Recovery-only counters are not whole-session counters. DSH turn completed is not engineering completed. Success 0/3. No successful runtime baseline.

Compare full successful runs only on identical task, initial repository contents, model, settings and DSH version. Report blocked runs separately. Require five consecutive verified Calculator runs, offline installation, then representative IPM tasks.

Preserve stalegreen, workspace seal and lock, independent review, verified RED, frozen input and test identity, GREEN, scope and approval. Prefer existing SDK/DSH mechanisms; do not automatically register solution projects or increase budgets. Do not remove a safety boundary until its replacement is qualified.
