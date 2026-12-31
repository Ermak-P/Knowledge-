> Historical design notes. Not current setup or migration instructions; see [README](../README.md) for the SQL Server-only release.

# K48–K54: background Learning and bounded work

| ID | Change | Qualification |
|---|---|---|
| K48 | Shared remote-check receipt | Validate the enrolled remote, tracked ref, revision and age before skipping fetch; explicit maintenance bypasses the throttle. |
| K49 | Atomic reviewed batch | Full SQLite validation and one candidate index per batch, preserving primary evidence checks, exact identity, manual disposition and refresh links. |
| K50 | Cooperative Discovery budget | 100 files per automatic invocation by default, internal chunks of 25; provisional checkpoints survive cancellation. Candidate publication remains atomic. |
| K51 | Reviewed-source cache | Versioned key includes project, provider/model, verified file hash and exact lines; no acknowledgement on invalid, rejected, truncated or interrupted output. Cache size is bounded. |
| K52 | Managed learning worker | Fixed project, explicit four-command allowlist, bounded frames, fresh database transaction for each command; process range is terminated on timeout or cancellation. |
| K53 | Durable background queue | Capture after completed turn, resume after host restart when project becomes active, preempt on new foreground turn, retry backoff. Exact approved rules remain separate from inferred candidates. |
| K54 | Timing and workload evidence | Counts and elapsed time for Git fetch/reuse, discovery inventory/chunk, SQLite quick check, control/receipt validation, deduplication, admission and model Review. |

## Reproduce the paired admission benchmark

Run from the Knowledge directory with its installed Python:

```powershell
python tests/benchmark_learning.py --queue 2000 --repeats 3
```

The default comparison is eight single writes versus one batch. To reproduce the
exact pre-change learning loop, export `src/knowledge/core/learning.py` from
`b5dd0cfb6ffca90d4368c8c6c9e742c3178dd574` and pass its path as
`--baseline`. Both variants use the exact same synthetic validated queue and
restore the same initial SQLite bytes before every sample. The benchmark reports
elapsed time, full-check counts and individual spans; both must admit eight
candidates and validate successfully.

## Boundaries

- Learning still proposes inferred technical facts; it does not apply candidates.
- The file and time limits govern the automatic Learning invocation, not the
  explicit update command. Inventory, Git operations and atomic publication can
  exceed the elapsed target; hard cancellation is the subprocess deadline.
- Pending jobs are processed at least once, with exact candidate deduplication.
  New user turns pause the queue; sustained foreground load can defer learning.
  A restart resumes a project's queued jobs when that project is active again.
- The persisted spool is bounded. Queue overflow is reported as failure rather
  than silently deleting old jobs. Host-local jobs are not a canonical source
  of truth and remain subject to normal repository/primary proof.
- Provider interruption depends on the DSH provider honoring its abort signal.
  Separate DSH hosts can replay an intent; database admission remains idempotent.
- Synthetic Linux measurements do not establish Windows/IPM production latency.

## Measured paired run

Synthetic Linux environment, queue seeded with 2,000 proposals (~2.30 MB SQLite),
three paired runs, exact previous learning implementation versus K49. Model
inference and remote network are excluded.

| Metric | Previous | Batched |
|---|---:|---:|
| Full SQLite checks per 8 reviewed observations | 16 | 1 |
| Median elapsed | 11,893.84 ms | 1,152.51 ms |
| Samples (ms) | 11,893.84; 13,589.69; 11,642.67 | 918.68; 1,161.26; 1,152.51 |

Approximately 10.3× faster in this paired workload; all samples admitted the
same count and passed structural validation. This is not a forecast of the
production repository's total post-turn latency.
