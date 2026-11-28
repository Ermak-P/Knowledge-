# Fingerprint qualification (experimental Windows NTFS path)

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
