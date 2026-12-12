# Remaining local DSH acceptance

## Required for Windows deployment

Use Windows x64 on local NTFS, Windows PowerShell 5.1, Git, Node.js 24.22.3, and the .NET SDK 10.0.404. Start in the clean `harness-dsh` checkout at the revision being qualified. The vendored DSH integration tests use `0.3.0-alpha.1`. Record the exact build and commit of the installed DSH distribution separately.

```powershell
Set-Location C:\LLM\Plugins\Harness-DSH
git rev-parse HEAD
$PSVersionTable.PSVersion
node --version
dotnet --version
$Temp = Join-Path ([IO.Path]::GetTempPath()) ('DSH acceptance ' + [guid]::NewGuid())
$Evidence = Join-Path $Temp 'evidence'
New-Item -ItemType Directory -Path $Evidence -Force | Out-Null
$env:DSH_QUALIFICATION_EVIDENCE = $Evidence
$env:DSH_ACCEPTANCE_PWSH_PATH = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$env:DSH_DOTNET_ACCEPTANCE = '1'
npm ci --include=dev --offline --cache (Join-Path $Temp 'npm-cache')
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
foreach ($Suite in @('test','test:library','test:native','test:acceptance','test:provider','test:systematic-tdd','test:systematic-native','test:compiler-provenance','test:mutation:safety','test:coverage:critical')) {
    npm run $Suite
    if ($LASTEXITCODE -ne 0) { throw "$Suite failed" }
}
```

`DSH_ACCEPTANCE_PWSH_PATH` selects the actual executable for SDK acceptance and the native engineering testkit. In the installed DSH profile also set `pwshPath: 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'` in the active PowerShell executor configuration for the 5.1 qualification pass. Keep the deployed `workspace-write` policy. Save test output and verify cancellation of a live test host, Unicode project paths, and actual build and test repair. The SDK fixtures use the checked-in local NuGet feed. For the other Windows isolation and process tests follow [the Systematic TDD qualification](../tests/qualification/isolation/README.md#windows-qualification).

## Required for production qualification

### Deployed profile, sandbox and native UI

Run these commands from the Harness source directory to prepare a disposable workspace and substitute the overlay paths. Use the actual distribution and its standard native-tool profile.

```powershell
$Harness = (Resolve-Path .).Path
$Workspace = Join-Path $Temp 'Projet vérification'
New-Item -ItemType Directory -Path $Workspace -Force | Out-Null
node --input-type=module -e "import {copyOfflineDotnetFixture} from './tests/fixtures/offline-dotnet.ts'; copyOfflineDotnetFixture(process.argv[1])" "$Workspace"
if ($LASTEXITCODE -ne 0) { throw 'Offline fixture preparation failed' }
git -C $Workspace init
git -C $Workspace add .
git -C $Workspace -c user.name='DSH acceptance' -c user.email='acceptance@example.invalid' commit -m 'Disposable baseline'
$Overlay = Join-Path $Temp 'harness-overlay.yml'
$HarnessPath = $Harness.Replace('\', '/')
$WorkspacePath = $Workspace.Replace('\', '/')
$EvidencePath = $Evidence.Replace('\', '/')
$Text = (Get-Content "$Harness\overlay.example.yml" -Raw).Replace('C:/LLM/Plugins/Harness-DSH/', "$HarnessPath/").Replace('C:/Temp/DSH-Smoke', $WorkspacePath).Replace('fingerprintMetrics: false', 'fingerprintMetrics: true').Replace("# checkEvidenceDirectory: 'C:/Temp/DSH-Evidence'", "checkEvidenceDirectory: '$EvidencePath'")
[IO.File]::WriteAllText($Overlay, $Text, [Text.UTF8Encoding]::new($false))
```

From the upstream DSH source checkout, launch the native web profile with the overlay.

```powershell
pnpm dsh web --patch "$Overlay"
```

1. Open a session in `$Workspace`. Request a small Calculator behavior change with `harness_run`. Confirm the actual preset selects native tools and that the desktop or web trajectory shows Planning, independent plan review, Scaffold when required, Testing, Coding, independent Verification, Refactoring assessment, Reviewing, and the final result. Confirm the UI and logs provide a task ID, check result, gate reason, repair attempt, and review outcome without dumping raw output.
2. Test the deployed sandbox with build/test artifacts and the temporary TRX root. Confirm read and write scope, denied build-control or out-of-scope mutations, and correct treatment of the native sandbox policy. Unload the plugin during an active test, then check that the run terminates, the test host exits, and the tool and handlers are removed.
3. Run a live TDD scenario with an expected RED failure, GREEN, and a refactor followed by GREEN. Change an input frozen by RED and confirm acceptance blocks.
4. Validate each additional DSH version selected for deployment. Record its exact tag/commit and repeat the native loader, shell, and lifecycle checks.

### Live model comparison

Use the current overlay and supported [settings](SETTINGS.md). Compare the same assignment, deployed DSH version, model settings and disposable baseline across revisions. Follow the [local scenario procedure](../tests/qualification/local/README.md), retaining the complete session and usage counters outside the repository. Compare completed and blocked runs separately. Test real RED/GREEN, test-defect recovery, frozen input rejection and bounded cancellation; do not re-enable removed configuration modes.

### Production Knowledge and local model

1. Use the deployed Knowledge MCP configuration against a disposable database with automatic candidate capture disabled. Confirm that allowlisted reads work, unavailable or timed-out tools cannot supply acceptance evidence, malformed and access-denied responses are visible to the role, and denied writes leave the database unchanged.
2. Configure the actual Qwen model via the deployed llama.cpp OpenAI-compatible endpoint. With the configured reasoning setting, run the workflow through delegated roles, verify structured tool calls and schema errors, interrupt a generation, and exercise a provider timeout and a context-limit error. Confirm bounded retries and an explicit blocked or cancelled outcome where required. Record the model identifier, llama.cpp revision, and DSH configuration.

## Optional diagnostics

Measure fingerprint time and path count on a disposable copy of the deployment repository. Inspect ignored or external inputs before using that checkout for qualification. If a Windows test fails, collect the DSH shell outcome and the failing test name or compiler code alongside the operating system, SDK, Node, and DSH versions.

## Focused DSH P0.1–P0.6 qualification

This qualification does not change the sandbox or Windows ACL configuration. The offline dependency set is pinned to DSH 0.3.0-alpha.1; qualify the matching deployed distribution separately. Do not mix packages from incompatible releases or mark an optional upstream capability qualified just because its package resolves.

1. Record the exact upstream distribution tag, package versions and commit. Run `npm run probe:upstream`, `npm run test:types`, `npm run test:native`, `npm run test:recovery`, `npm run test:coverage:critical` and `npm run test:mutation:safety`. The feature inventory reports resolution only; null means not resolved in the current Node environment, not necessarily absent from Desktop.
2. Agent API: retain the native subagent activation API while it provides ownership, cancellation and validated structured output. On the target distribution exercise real creation, child disposal and persisted session restoration; do not replace the native API with a second orchestration layer.
3. Replay: use the existing native TestKit for scripted scenarios. Qualify the upstream Replay package separately when available in the same release and offline dependency set. Do not add a synthetic replay implementation or retain duplicate mock tests with no unique assertion.
4. Guard: compare native repeat reminders with the hard-stop watchdog, and native dispatched-tool deadlines with the existing streamed-argument inactivity timeout and Knowledge circuit breaker. Retain the latter until equivalent observable behavior is proven. Test cancellation, stable failures with changing arguments, useful long reasoning and repeated tool cycles.
5. Compaction: enable the actual compactor in a disposable deployed profile. Force compaction during Planning, Testing after RED, Coding and Verification. Verify original direct requirements, contract identity, frozen file hashes, check receipts and diagnostic IDs; do not accept compacted summaries as evidence. Compare with a control run. The compact-discovery unit test only validates bounded prompt payloads, not upstream compaction.
6. Auto-Resume: use a disposable workspace; interrupt the Host after Planning, during a tool, after RED, during Coding and before final acceptance. On restart verify workspace ownership and all evidence before permitting a fresh run. The existing manual resume path rejects interrupted or unverifiable newer runs rather than resuming an older blocked task. Do not enable autonomous continuation of a partially completed engineering transaction until these checks pass. Preserve independent Knowledge recovery and checkpoints.

Record each result as passed, failed or unverified, with the exact version and evidence. No optional feature becomes a mandatory dependency without the corresponding native qualification.

### DSH 0.3.0-alpha.1 baseline

The exact upstream source tag is [dsh-v0.3.0-alpha.1](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.3.0-alpha.1). Its Subagent API still owns caller-delivered structured activations; do not replace it with manual Agent creation. The new TestKit requires the split SessionData, SessionStore and tool registry services. The Replay package consumes actual recorded session fixtures. Native timeout is cooperative and only covers dispatched tools. Compaction preserves shadowed events in the session log; it does not replace engineering evidence. Auto-Resume sends a message with source kind `session-auto-resume`, not a direct user message. The current Harness deliberately requires a direct user message, so automatic engineering continuation remains disabled until an explicit safe recovery contract is qualified.

The checked-in offline baseline was promoted from qualification run 48988228066. The temporary migration workflow has been removed. The regular qualification workflow now tests the single 0.3 baseline; do not reintroduce a second dependency set for 0.2.

### Remaining P0 boundaries

- The DSH adapter now requires the public native JSON Schema validator; the shared local validator remains for other runtime contracts and isolated tests. The scoped-tool restriction retry is a 0.3 inherited-versus-local visibility rule, not a 0.2 compatibility path.
- The upstream repeat reminder is advisory, keyed on consecutive model-direct calls and arguments. Harness stops unchanged *observations*, semantic cycles and repeated failures; dispatched-tool timeout does not bound streamed arguments or provide the run-wide Knowledge circuit breaker. These checks are not equivalent and must stay. No new Guard wrapper is needed.
- The existing native agent test records a real DSH JSONL session with scripted model output and feeds it to upstream LLM Replay, including consumption and tool-result assertions. This qualifies the recording/replay mechanism when CI passes; a sanitized real Qwen transcript is still required to qualify model-specific failures.
- The existing blocked lifecycle scenario forces native Compaction, checks shadowed events, original request recovery and unchanged workspace bytes. This is a closed-turn check, not in-flight RED/GREEN qualification.
- The existing cancelled/reopened lifecycle exercises the actual Auto-Resume message source boundary and rejects an automatic engineering run before child activation. Full startup-plugin restoration and interrupted engineering transaction recovery remain unqualified; do not enable them or treat an LLM summary as evidence.
