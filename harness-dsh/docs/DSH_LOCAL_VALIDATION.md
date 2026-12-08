# Remaining local DSH acceptance

## Required for Windows deployment

Use Windows x64 on local NTFS, Windows PowerShell 5.1, Git, Node.js 24.22.3, and the .NET SDK 10.0.404. Start in the clean `harness-dsh` checkout at the revision being qualified. The vendored DSH integration tests use `0.2.3-alpha.2`. Record the exact build and commit of the installed DSH distribution separately.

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

`DSH_ACCEPTANCE_PWSH_PATH` selects the actual executable for SDK acceptance and the native engineering testkit. In the installed DSH profile also set `pwshPath: 'C:/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'` in the active PowerShell executor configuration for the 5.1 qualification pass. Keep the deployed `workspace-write` policy. Save test output and verify cancellation of a live test host, Unicode project paths, and actual build and test repair. The SDK fixtures use the checked-in local NuGet feed. For the other Windows isolation and process tests follow [the Systematic TDD qualification](../qualification/final/README.md#run-windows-qualification-offline).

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

1. Open a session in `$Workspace`. Request a small Calculator behavior change with `harness_run`. Confirm the actual preset selects native tools and that the desktop or web trajectory shows Planning, Coding, Testing, Verification, the Gate, Reviewing, and the terminal result. Confirm the UI and logs provide a task ID, check result, gate reason, repair attempt, and review outcome without dumping raw output.
2. Test the deployed sandbox with build/test artifacts and the temporary TRX root. Confirm read and write scope, denied build-control or out-of-scope mutations, and correct treatment of the native sandbox policy. Unload the plugin during an active test, then check that the run terminates, the test host exits, and the tool and handlers are removed.
3. Run a live TDD scenario with an expected RED failure, GREEN, and a refactor followed by GREEN. Change an input frozen by RED and confirm acceptance blocks.
4. Validate each additional DSH version selected for deployment. Record its exact tag/commit and repeat the native loader, shell, and lifecycle checks.

### Thin Harness comparison

Use the generated overlay with `planApproval: on-request`, `fingerprintStrategy: auto`, `fingerprintMetrics: true`, `discoveredFacts: false`, `testQualityMode: blocking`, and `concludeRootTurn: false`. Keep the overlay budgets and `standard` presets. Use the same local model, provider settings and disposable baseline for every repeat. Run this smoke request against the checked-in fixture.

> PLAN APPROVAL: Use harness_run and TDD. Make `Calculator.Sum(10, 5)` return `16` in `App/Calculator.cs` and preserve ordinary addition for other inputs. Add a regression in `ArithmeticTests/SumTests.cs` using the existing xUnit project. Build `Acceptance.sln` and verify `ArithmeticTests/ArithmeticTests.csproj`.

Send the exact `APPROVE` command from the result. Reset the disposable workspace and start a fresh session between runs. Change one setting per comparison.

| Setting | Check |
|---|---|
| `discoveredFacts: true` | Evaluate only the selected existing projects, including single and multi-target fixtures. Confirm framework selection, unavailable SDK handling, cancellation, concurrent changes and settled process cleanup. Use the actual IPM layout on a disposable copy. |
| `testQualityMode: advisory` | Confirm real runnable RED and independent source review before Freeze. Exercise wrong oracles, broad exception assertions, parameterized cases, no tests, skipped tests, compiler errors, baseline failures, identity loss, changed sources, and stale receipts. |
| `concludeRootTurn: true` | On DSH builds exposing `ToolExecution.concludeTurn()`, confirm a completed or blocked Host result remains visible in the UI and session log without a final model request. Approval and clarification should still produce a normal response. Repeat with steering and your deployed preset. |

Run the original Calculator qualification request five consecutive times with no manual intervention after approval. Record engineering status, elapsed time, tokens by role, fingerprint calls and time, discovery reads and recovery activations. Compare compact prompts to `be2819071e36c1f6b41403066c7b0dee5cc77fcb` on the same task and configuration. Compare successful runs separately from blocked runs before moving to representative IPM tasks.

### Production Knowledge and local model

1. Use the deployed Knowledge MCP configuration against a disposable database with automatic candidate capture disabled. Confirm that allowlisted reads work, unavailable or timed-out tools cannot supply acceptance evidence, malformed and access-denied responses are visible to the role, and denied writes leave the database unchanged.
2. Configure the actual Qwen model via the deployed llama.cpp OpenAI-compatible endpoint. With reasoning disabled, run the workflow through delegated roles, verify structured tool calls and schema errors, interrupt a generation, and exercise a provider timeout and a context-limit error. Confirm bounded retries and an explicit blocked or cancelled outcome where required. Record the model identifier, llama.cpp revision, and DSH configuration.

## Optional diagnostics

Measure fingerprint time and path count on a disposable copy of the deployment repository. Inspect ignored or external inputs before using that checkout for qualification. If a Windows test fails, collect the DSH shell outcome and the failing test name or compiler code alongside the operating system, SDK, Node, and DSH versions.
