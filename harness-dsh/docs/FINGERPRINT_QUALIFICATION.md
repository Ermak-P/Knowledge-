# Fingerprint qualification

## Current implementation

On Windows x64 with the offline v3 helper available, `auto` uses the native metadata seal for large inventories. The separate ignored-input worker and its unconditional rejection have been removed. For at least 1,000 paths on NTFS it uses handle-relative directory batching. Smaller workspaces and unsupported filesystems use a fresh per-path seal. Read-access failures are explicit, including when Git would trust an unchanged index entry. Directory batching still checks the full Git-selected inventory, real file identity and metadata, name aliases, and directory changes. All strategies retain two independent seals around Stalegreen's Git-content snapshot.

Git-ignored .NET inputs outside the existing generated-output exclusions (such as restored legacy NuGet `.props` and `.targets`) are included in the seal and hashed using the same byte hash as frozen test inputs. Stable ignored inputs do not block planning. Their additions, removals and changes invalidate evidence, including task-local rollback; they never become authorized authored targets or bypass explicit path checks. The legacy `parallel` strategy name remains accepted for existing configurations and uses the native combined metadata mode without a separate ignored-input worker. This is not a complete arbitrary MSBuild input closure: existing observed compiler/evaluation input checks still apply, and changes to ignored inputs during restore may require a fresh check. No protection is inferred from a passing Guard alone.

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
node tests/benchmarks/benchmark-fingerprint-scale.mjs 100,1000,10000,40000 5 60000 auto --baseline (Join-Path $baseline 'harness-dsh')
```

Each scenario starts a new process and reports its first computation separately. First-run timings can still include warm filesystem cache effects. The five repeated samples report median, p95, minimum, and maximum. The output contains one JSON record per scenario and version, with actual Git command counts from Git Trace2, native and content timings, and a comparison against the baseline.

### Read-only repository benchmark

```powershell
node tests/benchmarks/benchmark-fingerprint.mjs 'C:\path\to\repository' 5 60000 auto
```

The benchmark opens the existing working tree where it stands. It disables optional Git index writes and filesystem-monitor hooks and writes temporary Git tracing outside the repository. The repository must be a Git root and the process must have read access to eligible files. The tool emits elapsed times and status without running commands from the repository or contacting remote services.

## Results

Record measurements against the exact revision and supported target environment outside the checkout. Previous measurements and optimization notes are retained in [Git history](https://github.com/Ermak-P/Knowledge-/blob/428be131357a65afb46ab1fbb3e1f13c7255d8e2/harness-dsh/docs/FINGERPRINT_QUALIFICATION.md), not current qualification evidence.
