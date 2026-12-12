# Local Harness qualification

Use Windows x64 on local NTFS, Windows PowerShell 5.1, Git, .NET SDK 10.0.404, and the Node.js version pinned by `package.json` (Node 24.22.3 or a compatible 24.x release, or 26.13.1 and later). For live runs use your deployed DeepSeek Harness build with native PowerShell tools and the workspace-write sandbox. Configure the local llama.cpp endpoint and Qwen3.8 model in that profile. Record the same model, provider, sampling, reasoning, and cache settings for both revisions. Native testkit runs use scripted responses and can run without a model server.

Start in `harness-dsh` in a checkout or extracted source release with the checked-in `vendor` directory. Install the locked packages from the bundled archives.

```powershell
npm ci --include=dev --offline --cache (Join-Path $env:TEMP ('dsh-npm-' + [guid]::NewGuid()))
$q = '.\tests\qualification\qualify-local.ps1'
$out = Join-Path $env:TEMP ('dsh-qualification-' + [guid]::NewGuid())
$null = New-Item -ItemType Directory $out
& $q Environment -Destination (Join-Path $out 'environment.json') -DshVersion '<deployed DSH tag or commit>'
```

## Windows and real SDK checks

```powershell
$env:DSH_ACCEPTANCE_PWSH_PATH = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$env:DSH_DOTNET_ACCEPTANCE = '1'
npm test
npm run test:provider
npm run test:acceptance
npm run test:native
npm run test:systematic-native
npm run test:appcontainer-isolation
```

The suite includes host doubles, the native DSH engine and tool testkit, actual .NET build and test, and Windows process isolation checks. For a ZIP of the established systematic suites and native safety evidence, run `powershell.exe -NoProfile -File .\tests\qualification\qualify-systematic-windows.ps1 -OutputParent $out`.

## Live Calculator and Orders runs

```powershell
$calculator = & $q Prepare -Scenario Calculator -Path $out | ConvertFrom-Json
$orders = & $q Prepare -Scenario Orders -Path $out | ConvertFrom-Json
$calculator
$orders
```

Each run gets a disposable Git repository, a local NuGet source, an overlay, an evidence directory, and one English assignment. Start the deployed DSH application with the generated overlay. With an upstream checkout, for example, run `pnpm dsh web --patch $calculator.overlay` from the DSH checkout. Set the active Windows shell executor to the same 5.1 executable as above. Open a new session rooted in the generated `workspace`. Submit the contents of `assignment.md` as the user message. Repeat with the Orders workspace and overlay.

Save the original DSH session directories and Harness stdout. Record each terminal host status and inspect the task groups, role stages, independent RED/GREEN and gate results, and any repair. The Orders application lets the model choose its task decomposition. Use the scripted five-task case in `test:native` to force five distinct dependency stages and failures. A successful CLI run alone does not prove that DSH accepted every task or executed RED independently.

After each completed session, supply the actual relative project paths. `Validate` builds the application, requires fresh test results with passing executed cases for every supplied project, and runs independent CLI input cases. Output goes outside the workspace. Project paths below are examples.

```powershell
& $q Validate -Scenario Calculator -Path $calculator.workspace -Destination $calculator.evidence `
    -AppProject 'Calculator/Calculator.csproj' -TestProject @('Calculator.Tests/Calculator.Tests.csproj')
& $q Validate -Scenario Orders -Path $orders.workspace -Destination $orders.evidence `
    -AppProject 'Orders/Orders.csproj' -TestProject @('Orders.Tests/Orders.Tests.csproj')
```

## Fingerprint

```powershell
npm run benchmark:fingerprint:scale -- 100,1000,10000,40000 5 60000 auto
& $q Fingerprint -Path 'C:\path\to\repository' -Iterations 5 -Strategy auto `
    -Destination (Join-Path $out 'fingerprint.json')
```

Run the synthetic benchmark from each revision with identical arguments. The existing-repository benchmark is local and read-only. Its report and temporary Git traces live outside the measured repository. Keep the requested dirty or clean state stable during a benchmark. Record first-call times separately from repeated medians and use the same strategy when comparing versions.

## Session comparison and archive

Copy only the DSH session directories and Harness logs for the relevant runs into separate inputs, one directory per revision. Extract ZIP inputs before analyzing them. Capture complete session directories, including child sessions, and use equal numbers of runs with the same tasks, deployed DSH build, and model settings. Keep successful and blocked runs in the reported cohort, and inspect success rate and retries alongside tokens. Approval or clarification responses are intermediate states.

```powershell
$baseline = 'C:\qualification\2445482-sessions'
$current = 'C:\qualification\current-sessions'
& $q Analyze -Path $current -Destination (Join-Path $out 'current.json')
& $q Compare -Baseline $baseline -Current $current -Destination (Join-Path $out 'comparison.json')
$diagnostics = 'C:\qualification\diagnostics-to-share'
& $q Archive -Path $diagnostics -Destination (Join-Path $out 'diagnostics.zip')
```

The analyzer handles DSH `session[.vN].jsonl` and `session[.vN].jsonl.zstd` generations plus Harness `.log` files. Session usage includes the root and archived descendants and excludes inherited seed history. Harness activation logs give role-level prompt and schema character counts, elapsed times, stop reasons and tool counts. DSH input, cache-read and cache-write counters are disjoint, so their sum is logical input. Durable and Harness log totals can overlap and are reported individually. Missing counters, mismatched run counts, or missing terminal outcomes leave the reduction unqualified. Inspect redacted local evidence before sharing. DSH archives can contain prompts, source excerpts, and workspace paths.

## DSH 0.3 P1 SDK qualification (opt-in)

Use the locally available `@deepseek-ai/dsh-sdk-client` 0.3.0-alpha.1 and the matching DSH CLI module. This optional client is not in the offline test vendor set; do not install it from the network on a restricted workstation. Use a fresh SDK home and the disposable Calculator/Orders workspace prepared above. Configure only a local provider in the SDK home, keep workspace-write permission, and disable any external telemetry. Use the `sdk-preset` profile, preserve the standard preset and omit the web-only handoff panel from the SDK patch. DSH reserves stdout for JSON-RPC; if plugin logging corrupts the protocol, treat it as a qualification failure, not a successful task. Run:

```powershell
node tests/qualification/qualify-sdk.mjs $calculator.workspace $sdkHome $sdkPatch $calculator.assignment $localProvider $model $dshCliModule
```

The runner checks the root Host's matching tool result rather than the model's final text. Then run the existing `Validate` action for independent project checks. The SDK smoke does not qualify Desktop, Windows ACL, or cancellation. No automatic CI job or network package installation is added.

## Native P1 checks (manual, no CI expansion)

Install or expose the optional matching 0.3.0-alpha.1 packages locally, without changing the offline lockfile. Run the real C# LSP and named PTC registry checks in a disposable workspace:

```powershell
$env:DSH_CSHARP_LS = 'C:\LLM\Tools\csharp-ls.exe'
node --experimental-strip-types --test tests/qualification/p1-native.test.ts
$env:DSH_P1_SPILL = '1'
node --experimental-strip-types --test --test-name-pattern 'native conclusion preserves a blocked result' tests/native/native-engineering.test.ts
Remove-Item Env:DSH_P1_SPILL
```

LSP exercises all four operations against a real locally installed C# server. PTC exercises a named registry with a real Node backend, serial bindings, and an actual guard denial under a read-only policy. This does **not** authorize arbitrary model-written PTC programs in the engineering workspace: `disableNodeApi` is not an OS isolation boundary, the native read-only policy is not equivalent to the Harness path/frozen-input scope, and external process effects require independent qualification. The global PTC root remains incompatible with direct Host and structured-output tools. Spill is tested with the native policy and local store during the existing blocked-result/Compaction scenario. Missing packages or unavailable confinement are failures of the optional qualification, not passes.

### Jobs, Timeline, UI Slots: replacement decision

Native Shell already uses the DSH subprocess backend. `ctx.jobs` provides background ownership, output rings and settlement notifications, not the exact proof of an empty Windows .NET Job Object before releasing the Harness workspace lock. Keep the Windows supervisor and synchronous Host check ownership. Reuse the current process cancellation acceptance checks; do not create a second asynchronous .NET execution route. Timeline is model-owned and has its own task/control state and timed model reports; keep the Host-derived handoff journal. UI Slots require a compiled client plugin and a supported client data transport, neither of which is part of the existing offline server plugin. Do not replace the current UI with a parallel graph until the same Host facts and click-only detail behavior can be delivered through native slots. Session Query now supplies exact event coordinates through the existing panel, and sessionStats remains diagnostic only. Knowledge stays portable MCP; no DSH-specific persistence or orchestration is added to it.

### P1 final regression and duplication audit

The managed role's advertised native tools are checked against the exact existing allowlist plus structured output; a locally included named PTC program, unapproved LSP or workflow must fail closed even when inherited restrictions cannot mask it. C# LSP shares the existing discovery admission, deduplication and Planning budget; rendered navigation is counted but never retained as source evidence. Native and fallback panel transports use the same render path and trace reader. Keep the optional fallback until real Desktop qualification; do not activate both. Native sessionStats adds timing observations only; the existing activation usage/evidence counters remain authoritative. No independent job registry, LSP client, spill store, telemetry service or Knowledge persistence is introduced. PTC production use remains disabled pending actual sandbox qualification; the qualification scripts are not evidence of successful local runs.
