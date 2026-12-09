# Native qualification and remaining gates

The historical December 2–3 implementation, pilot results and detailed environment instructions remain available in the [pinned historical document](https://github.com/Ermak-P/Knowledge-/blob/501e78ba6bfa63f2965286f87058c28aad01a4a5/harness-dsh/qualification/final/README.md). Those results do not qualify the current revision. Historical executable checkpoint, isolated publication and advisory-cache experiments are retired.

## Active observations

Use the ordinary overlay and current [settings](../../../docs/SETTINGS.md). Optional live compiler observations use SDK-built `tools/runtime/native-tasks/NativeTasks.csproj` and `tools/runtime/semantic-facts/SemanticFacts.csproj` assemblies outside the workspace. Enable `experimentalSemanticCompilation`, `experimentalEvaluatedGraph` and `experimentalCompilerProvenance` only for deliberate observation. Actual controlled SDK/test checks remain mandatory.

## Windows qualification

Run `tests/qualification/qualify-systematic-windows.ps1` with Windows x64, PowerShell 5.1, supported Node and the installed .NET SDK; select an existing output parent outside the repository. The driver records exact source identity, logs, and individual suite results. `-NUnitCache` selects the local NUnit package cache; `-FsCheckVersion` and `-StrykerExe` are optional fixture-only checks. Run `npm run test:systematic-native` for real SDK/TRX checks on six authored disposable tasks; no live repository publication. Run `npm run test:appcontainer-isolation` and `npm run test:acl-isolation` for independent isolation qualification. Do not alter the IPM ACLs, install untrusted dependencies, or bypass native process teardown. Retain diagnostic evidence if cleanup is unconfirmed.

## Acceptance

Current test-defect recovery is a normal Testing restart under the existing lock, with owned source restoration, independent coverage review, fresh RED/GREEN and final acceptance. See [testing policy](../../../docs/TESTING-QUALITY.md). Validate on real DSH/OpenCode and IPM before declaring live-model qualification; successful synthetic fixture tests alone are insufficient.

