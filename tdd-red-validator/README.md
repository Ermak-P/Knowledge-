# tdd-red-validator

Companion plugin for **DeepSeek Harness 0.3.0-rc.1** and **tdd-enforcer 0.7.0**. It fixes false RED for .NET/VSTest without modifying the enforcer, Superpowers, Knowledge or the old Harness.

The enforcer treats an unsuccessful test shell command as RED, including compilation/restore and executable errors. This plugin uses DSH's public `tools/pre-execute`, final `ctx.tools.guard`, `tools/execute` and managed `ctx.subprocess` APIs. It validates the transition before the enforcer's tool body runs; the enforcer still owns its state, file restrictions and snapshots.

## Install on Windows

From this repository's checkout (example path, substitute your actual checkout):

```powershell
Set-Location C:\LLM\Plugins\tdd-red-validator
npm ci --omit=dev
& $Dsh plugin --profile desktop add (Get-Location).Path
& $Dsh plugin --profile desktop list --depth 0
```

Install/enable `tdd-enforcer` separately. Restart DSH after installing. The validator has no build step, no knowledge database and no runtime dependency on the old Harness. It requires the standard DSH tools, sessions and subprocess services. If it is not loaded, upstream behavior is unchanged: check the profile before trusting RED.

## Configure a target

Before enabling TDD, configure the project's `.tdd/rules.json` using tdd-enforcer, including exactly **one** full-suite command for the test project:

```json
{
  "blockedInRed": ["src/**"],
  "blockedInGreen": ["tests/**"],
  "testCommands": ["dotnet test \"tests/Calc.Tests.csproj\" --configuration Debug --framework net10.0 --disable-build-servers"],
  "timeoutSeconds": 120
}
```

Adjust file globs to your project, and ensure the project's Git ignores generated `bin/`, `obj/` and `TestResults/` in every project; otherwise upstream phase enforcement may treat build output as forbidden changes. Run DSH from the project root (not the plugin's own checkout). Use the modern `.tdd/` layout.

Create **`.tdd-red-validator.json` in the same project root**:

```json
{
  "testProject": "tests/Calc.Tests.csproj",
  "framework": "net10.0",
  "configuration": "Debug",
  "expectedTests": ["Calc.Tests.Add"],
  "testFiles": ["tests/CalcTests.cs"],
  "productionFiles": ["src/Calc.cs"]
}
```

- Paths are workspace-relative, forward-slash-separated files. All listed files must exist by the time the gate is called. The test project and framework must agree exactly with the enforcer command. Configuration defaults to Debug; `productionFiles` is optional if only assertion failures are expected.
- During each RED cycle the agent updates `expectedTests`, `testFiles` and `productionFiles` for the current task **before** calling `next_tdd_phase`. Do not change upstream rules while TDD is enabled. Keep the same expected test inventory through GREEN; on the next RED cycle select the next failing tests. No user confirmation is needed per cycle. The test suite is always unfiltered, so unrelated failures cannot be hidden by a filter.
- Select unique exact TRX fully qualified method names or display names. For a parameterized method with multiple cases, enumerate the exact failing display names; an ambiguous method-only selector fails closed.
- The policy accepts FluentAssertions with a real assertion stack and source-located target test caller, or NotImplementedException thrown from a configured production file with a target test caller. For the latter, create compile-ready contracts/stubs before RED. A compile error is never RED. Unsupported diagnostic shapes are rejected, not guessed.
- Use `/tdd-on` and `next_tdd_phase` as usual. On denial the returned reason tells the agent what to repair; correct the issue and call the tool again.

Example instruction for the agent:

> Use tdd-enforcer and tdd-red-validator. Before each RED transition, write the exact test identities and relevant source files for this cycle to .tdd-red-validator.json. Do not edit the contract to hide an unrelated failure. A compile, discovery, infrastructure or unknown diagnostic error is not RED. Only advance after the validator allows it.

## Verification

The gate builds the same test project and framework, runs VSTest with `--no-build --no-restore` into a fresh private temporary directory, validates the TRX, and removes that directory. It requires successful build, exact execution counters and identities, exit/TRX agreement, no skipped/aborted/empty runs, and no unrelated failures. GREEN requires all tests and the configured target inventory to pass. A final same-invocation guard requires a fresh proof and detects changes to phase, configuration, selected files and the test project before dispatch. Transitions in a single DSH host are serialized.

```powershell
npm ci
npm test             # unit/negative cases + real DSH pipeline and upstream enforcer, simulated dotnet
npm run test:dotnet  # optional, real .NET 10 SDK + NuGet restore + actual FluentAssertions/xUnit tests
```

The latter checks compilation failure, a real assertion RED, passing GREEN, then another RED/GREEN cycle using a genuine NotImplementedException stub. All tests use disposable workspaces. The real SDK smoke passed on Linux with .NET SDK 10.0.405, VSTest, xUnit 2.9.3 and FluentAssertions 7.2.0. Windows Desktop qualification is still required.

## Deliberate limits

- Initial scope: one local trusted .NET/VSTest test project, one target framework; no MTP, solutions, multiple commands, skip handling, custom test SDK or arbitrary shell commands. Unsupported configurations fail closed for `next_tdd_phase`. If another DSH policy requests approval for that tool rather than allowing it, the validator will not build before approval and its final guard will deny the unverified transition. Use a trusted project/profile where the automatic TDD transition is allowed by the other policies. This is not a security sandbox: like tdd-enforcer, the plugin runs trusted repository build/test code with the host's subprocess service.
- A successful transition runs tests twice: once with verified TRX here and once inside upstream. The enforcer exposes no public validated-runner injection seam. Use sequential sessions with no concurrent edits to the project. Checks are not atomic against external writes or changes by upstream between verification and snapshot.
- Human slash commands/UI overrides (`/tdd-green`, `/tdd-red`, etc.) bypass the enforcer's automatic tool gate. Do not use them to bypass failed validation. The upstream `previous_tdd_phase` rollback remains destructive and is not changed by this plugin. Use a disposable project for initial qualification.
- The validator proves execution and a supported failure category, not that an assertion fully expresses the user's requested behavior. No agents, planning, recovery loop, or task lifecycle management are implemented.
