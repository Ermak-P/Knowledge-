# Fingerprint qualification

## Current implementation

On Windows x64 with the offline v3 helper available, `auto` overlaps each Git-ignored input scan with the matching file inventory and metadata scan. For at least 1,000 paths on NTFS it uses handle-relative directory batching. Smaller workspaces and unsupported filesystems use a fresh per-path seal. Read-access failures are explicit, including when Git would trust an unchanged index entry. Directory batching still checks the full Git-selected inventory, real file identity and metadata, name aliases, and directory changes. All strategies retain two independent seals around Stalegreen's Git-content snapshot.

Each seal now carries the Git index stage, mode, and blob IDs. A dirty working file can conceal a concurrent staged-blob change in the upstream content digest. The index seal catches that change with the same Git command already used to enumerate paths. The checked-in x64 helper requests read access when opening each file. Local v3 builds use MSVC with `cl.exe /std:c++17 /O2 /MT /EHsc workspace-seal-win.cpp /Fe:workspace-seal-win-x64-v3.exe /link /INCREMENTAL:NO /Brepro` in an x64 developer shell. Release installation already includes the compiled helper.

### Exact baseline comparison

Run in PowerShell 5.1 from `harness-dsh`. This extracts the exact baseline source into a separate directory using Git archive. Both versions use the same installed Stalegreen version, Git, Node, strategy, budget, instrumentation, and synthetic worktrees.

```powershell
$baseline = Join-Path $env:TEMP ('dsh-fingerprint-baseline-' + [Guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $baseline
$sourceArchive = Join-Path $baseline 'baseline.tar'
git -C .. archive --format=tar --output=$sourceArchive 2445482936adb691be0848413e2a21d2489c7177 harness-dsh/src
if ($LASTEXITCODE -ne 0) { throw 'Baseline archive failed' }
tar.exe -xf $sourceArchive -C $baseline
if ($LASTEXITCODE -ne 0) { throw 'Baseline extraction failed' }
node scripts/benchmark-fingerprint-scale.mjs 100,1000,10000,40000 5 60000 auto --baseline (Join-Path $baseline 'harness-dsh')
```

Each scenario starts a new process and reports its first computation separately. First-run timings can still include warm filesystem cache effects. The five repeated samples report median, p95, minimum, and maximum. The output contains one JSON record per scenario and version, with actual Git command counts from Git Trace2, native and content timings, and a comparison against the baseline.

### Windows measurements on 2026-12-06

Windows 10.0.26300 x64, AMD Ryzen 7 4800H, 16 logical CPUs, Node 24.19.0, and Git 2.56.1.windows.2. The paired run completed all 96 computations with no unavailable results. Git Trace2 observed 768 commands, eight per computation across both versions. Times are in milliseconds. Repeated samples show median and minimum–maximum. Native and content phase columns show repeated-sample medians.

| Tracked files | Tree | First, baseline → current | Baseline repeated | Current repeated | Native, baseline → current | Content, baseline → current | Median speedup |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 100 | Clean | 1206 → 884 | 1239 (1129–1275) | 999 (944–1182) | 0 → 0 | 588 → 550 | 1.24× |
| 100 | Modified | 1047 → 853 | 1056 (1038–1072) | 850 (828–874) | 0 → 0 | 499 → 505 | 1.24× |
| 1,000 | Clean | 1193 → 908 | 1258 (1225–1298) | 941 (910–1100) | 193 → 173 | 531 → 507 | 1.34× |
| 1,000 | Modified | 1449 → 2039 | 1395 (1278–1530) | 1117 (945–1312) | 212 → 187 | 614 → 638 | 1.25× |
| 10,000 | Clean | 2633 → 1922 | 2544 (2148–3003) | 2117 (1820–2300) | 983 → 825 | 716 → 728 | 1.20× |
| 10,000 | Modified | 2106 → 1831 | 2022 (1952–2162) | 1796 (1767–2436) | 838 → 747 | 555 → 631 | 1.13× |
| 40,000 | Clean | 7629 → 27641 | 9832 (7876–14775) | 7984 (6690–8856) | 5040 → 3709 | 1158 → 1608 | 1.23× |
| 40,000 | Modified | 10169 → 9679 | 12668 (11137–14955) | 8726 (7077–10286) | 5344 → 3641 | 1858 → 2466 | 1.45× |

**PARTIAL.** The repeated samples improved by 1.13–1.45×, below the 5× target. At 40,000 files, both fresh metadata sweeps and ignored-input discovery still dominate. The overlapping hidden-workspace scan wall medians were 6172 ms clean and 6538 ms modified, including time spent on the matching native scan. Stalegreen added 1608 ms and 2466 ms medians for the content phase. The first 40,000-file clean computation varied considerably on this host. The installed Node version was below the package's supported engine range. Repeat on the target machine with a supported Node version.

Real Git and Windows tests covered content changes, creation, deletion, rename, a staged blob change under fixed dirty bytes, an external edit during the fingerprint, restored modification times, ignored .NET inputs, junctions, hard links, Windows ACL read denial, and a one-millisecond budget. The Windows file-symlink test requires Developer Mode or elevation on this machine and was skipped. Real repository timing and any privileged file-symlink check remain local validation steps.

### Read-only repository benchmark

```powershell
node scripts/benchmark-fingerprint.mjs 'C:\path\to\repository' 5 60000 auto
```

The benchmark opens the existing working tree where it stands. It disables optional Git index writes and filesystem-monitor hooks and writes temporary Git tracing outside the repository. The repository must be a Git root and the process must have read access to eligible files. The tool emits elapsed times and status without running commands from the repository or contacting remote services.

## Historical implementation and results

The original Node.js path performs an lstat and a native realpath for every Git-selected path twice per fingerprint. The experimental Windows x64 helper opens each existing path once, obtains file identity, volume, size, attributes, creation/write/change timestamps from that handle, checks the canonical path on the same handle, and parallelizes the independent file inspections. It retains the two Git path/hidden-input scans, the two metadata seals, and the upstream stalegreen fingerprint. No cache or watcher is introduced.

The implementation and experimental strategies are consolidated in main. The 5x performance target is not yet qualified. The helper is compiled from checked-in C++ source using the Windows SDK with a static C++ runtime. The versioned Windows x64 executable is checked in alongside its source and SHA256SUMS. On Windows x64 with at least 1000 selected paths, auto uses the native strategy if the helper is available; otherwise it uses the original Node implementation. Other architectures and explicitly unsupported filesystems retain the original implementation. Read/access/path errors fail closed; they are not bypassed by fallback. No new npm dependency or installer is needed.

## Benchmark

Run on the same Windows machine and identical Git fixtures:

```powershell
npm run benchmark:fingerprint:scale -- 1000,40000 5 60000 legacy,native,combined,parallel,directory
```

The gate requires both clean and dirty 40,000-file fixtures to meet 5x median speedup, median below 1s, p95 below 2s, and no unavailable results. It measures fingerprint only, not fixture setup. The reference machine and CI runner are different; record CPU, OS, Node version, timings and skip counts. A passing correctness suite alone is not proof that the speed target was met. The native helper is retained in main, but the newer experimental modes are opt-in for benchmarking. A successful correctness run does not establish the performance target.

Second-stage experiment: `combined` queries FileAllInformation for basic metadata, identity and size in a single native call; the canonical path check remains. The lifecycle final gate checks all contracts against one bounded pair of fresh snapshots and compares the review snapshot to that same pair. The test suite explicitly exercises a mutation or evidence receipt during a batched gate. No historical fingerprint is reused as a new snapshot. The combined mode is not enabled by default pending qualification.

Additional experimental modes: `parallel` overlaps the independent ignored-input Git scan with path selection and handle inspection; `directory` additionally groups exact filenames by validated directory handles, uses relative file opens and double directory-name/identity enumeration. File timestamps, size and identity still come from each open file handle, never cached directory timestamps. Native results are compared byte-for-byte in a differential regression. The lifecycle missing-evidence gate is fail-closed without a scan, and a multi-task final gate can share a fresh snapshot pair. None of the new strategies is selected automatically pending correctness and performance qualification.

The v2 helper uses a versioned executable filename and a `--version` protocol probe in CI to avoid accidentally reusing v1 executables from an overlaid checkout. Direct helper tests canonicalize their temporary root, as production does. Cancellation tests observe actual process exit for a bounded three seconds; a surviving process is still a failure and the private fixture release marker is written only after the assertion. This is a diagnostic improvement, not proof that a real process leak was fixed.

To require the target for a specific candidate, run the same command with `legacy,<candidate> --require-speedup`. The first native A/B comparison achieved about 2.62x at 40,000 files. The later strategy comparison is tracked in [Windows CI](https://github.com/Ermak-P/Knowledge-/actions/runs/46162402614). The local cancellation-process failure is not considered resolved merely by adding a bounded observation window.

## Windows target-machine measurements (2026-11-28)

User-supplied Windows 10.0.26200, Node 26.13.1, Core Ultra 7 265K (20 logical CPUs), 40,000 tracked synthetic files; five warm samples plus first per strategy and scenario. All 60 samples available. Median clean/dirty milliseconds: legacy 5701/5666, native 1825/1827, combined 1874/1893, parallel 1496/1595, directory 968/975. Directory speedup 5.89x/5.81x; p95 978/987 ms. All three performance targets passed on this machine, and all 34 unit/host tests passed. The Windows CI runner independently completed 34 unit, 15 native (one skip) and one acceptance test, but directory speedup there was 3.37x/3.72x, below the performance target. Local acceptance still failed twice because testhost survived cancellation beyond three seconds. No claim of a universal 5x speedup or a cancellation fix is made. Real IPM qualification remains pending.

The engineering plugin now accepts `fingerprintStrategy: directory` as an explicit opt-in in its config; default `auto` is unchanged. The target-machine results establish the reason to try that setting, not a universal default change. New config wiring needs a separate regression run.

### Warm small-workspace scheduling

Automatic sealing now avoids worker startup for the ignored-input scan when the previous path inventory is below the native threshold. This hint affects scheduling only: each seal still enumerates the current Git index and ignored .NET inputs and verifies current file metadata. Explicit parallel/directory benchmarks retain their scheduling. `sealHiddenWorkers` reports worker startups per fingerprint. The regression checks that two warm small-workspace seals still issue four Git commands, inspect the same inputs, produce the same digest, and reject a newly ignored source. Speedup on IPM is not established by this change; qualify with the existing clean/dirty scale and real-workspace benchmarks.

### Reuse path encoding across budget changes

The primary, bounded recovery and extended recovery calls use one fingerprint engine. Only the sorted paths, membership and native input encoding are retained. The next invocation independently enumerates the Git index and ignored source inputs and validates membership before using that representation; both complete metadata seals and the content fingerprint are rebuilt. Each call uses its actual bounded deadline. Tests assert two fresh inventories on a budget change, four Git commands, equal digest on unchanged files, rejection of an invalid budget and a newly ignored source. This removes allocation/sorting overhead on shrinking recovery budgets without reusing acceptance evidence. Wall-clock impact on IPM remains to be measured.

### Batched Git index hashing

Every tracked Git index record is still validated and hashed in its original enumeration order, including records outside the requested ignore projection. The SHA-256 stream and domain separator are unchanged; batches of 512 NUL-terminated records replace one native hash update per record. Unit checks compare against the original algorithm for empty, boundary and multi-batch inventories, including Unicode paths; staged-only and concurrent index mutation regressions remain active. `sealIndexHashBatches` records the number of hash batches across both seals. This reduces hash-call overhead, not Git invocations or acceptance checks. Real IPM wall-clock improvement is not yet measured.

### Skip a discarded pre-repair batch

When final review has queued the first delivery task for repair, the pre-repair multi-task evidence batch is not used by any decision and would immediately become stale. Skip exactly that batch (two complete Fingerprints). All frozen RED contracts are still checked, the repair qualifies its own inputs, later dependencies are refreshed in delivery order, and the final post-review batch retains both fresh Fingerprints. A regression asserts that the unused batch is absent and the final required snapshot check remains present.
