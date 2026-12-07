# Harness for DeepSeek Harness (DSH)

## Source layout

- `src/core/` — shared orchestration, planning, testing, recovery, workspace, evidence and UI state.
- `src/dotnet/` — shared .NET runner, compiler, discovery, testing and process support.
- `src/adapters/dsh/` and `src/adapters/opencode/` — platform-specific integration.
- `src/contracts/` — platform contracts; `src/native/` and `src/reprolab/` — native helpers and verifier library.
- `src/engineering.ts`, `src/index.ts`, `src/handoffs.ts` — public DSH compatibility entry points only. Internal code imports implementations directly.
- `tests/` — unit, integration, contracts, native, OpenCode, qualification, support and fixtures. Test suite membership is unchanged by this layout migration.
- Historical qualification reports retain original source paths as evidence for their recorded revisions.

## Documentation

- [DSH installation](docs/INSTALL-WINDOWS.md) · [OpenCode installation](docs/INSTALL-OPENCODE.md)
- [Testing quality](docs/TESTING-QUALITY.md) · [Workspace hardening](docs/WORKSPACE-HARDENING.md)
- [Local validation](docs/DSH_LOCAL_VALIDATION.md) · [Fingerprint qualification](docs/FINGERPRINT_QUALIFICATION.md)
- [Dependency audit](docs/DEPENDENCY-AUDIT.md) · [Dependency inventory](docs/DEPENDENCIES.csv)
- [Historical thin-Harness baseline](docs/THIN-HARNESS-BASELINE.md) · [Historical handoff](docs/THIN-HARNESS-HANDOFF.md)

**Approved scope:** the owner approved the consolidated DSH-01–06 roadmap on 2026-11-26 and authorized mocked validation where the native environment is unavailable. See [the independent acceptance report](https://github.com/Ermak-P/Knowledge-/blob/9e3c58d4682aad81b01d16099e78a717281d0436/harness-dsh/DSH_ACCEPTANCE_REPORT.md) for current native evidence and deployment verdicts.

## Boundaries

DSH only, in-place, isolated under harness-dsh/. No changes to legacy Harness, Knowledge, main, installers, migrations, databases, custom model providers, agent loop, custom fingerprint engine or dashboard. Knowledge remains an independent MCP service. Do not execute legacy tests. Additional features require approval.

## Architecture

Alternative D: import the public verification library primitives, without activating the Goal-bound VerificationService or forking upstream. Task contracts are immutable, minted by the trusted host from Planning's structured output; the actual current user message is the basis. Origin is truthfully model-self-declared (Planning), not a claim of independent upstream intent capture. The host checks plan shape and file scope; final Reviewing checks original intent.

- `src/index.ts`: DSH-01 passive observer retained independently.
- `src/engineering.ts`: native tool entry points, direct native subagent activations, tool-result capture and monotonic execution guard. Native role presets are configurable; defaults use the installed standard preset, with role prompts and host guards. Native Workflow is not required for this sequential design.
- `src/core/orchestration/lifecycle.ts`: task-scoped immutable contracts, run-local ordered in-memory evidence and capture failures, exact selectors, upstream oracles and CompletionGate, bounded repair and final review.
- `src/dotnet/index.ts`: Git-based project discovery, scoped paths, trusted native shell build/test, fresh TRX interpretation, real exit status, cancellation and timeout.
- `src/core/testing/tdd.ts` and `src/reprolab/`: TDD controller and reused MIT pure RED/GREEN/regression functions. No worktrees.
- `src/core/ui/handoff-state.ts`, `src/handoffs.ts` and `src/adapters/dsh/handoff-client.js`: bounded passive handoff journal and optional Desktop/Web graph on the existing DSH listener. No extra runtime dependencies, build step or model calls.

Planning -> for each task (optional Testing/RED -> Coding -> Testing if applicable -> GREEN if TDD -> independent Refactoring assessment (eligible TDD) -> GREEN again if changed -> Verification/Task Gate) -> final revalidation -> independent Reviewing -> complete or targeted repair. Deterministic missing/stale checks run through the native shell service without extra model requests. Already-current canonical tool evidence is reused. Semantic ACs require a fresh independent verifier that actually read the cited target. Reviewing reads changed planned files and receives the original request, plan, and a bounded real Git diff. Only the host sets COMPLETED. Missing evidence, unavailable freshness, cancellation, infrastructure problems or exhausted repair attempts never become success. The default repair budget is three Coding attempts per task; at most one explicitly requested TDD refactor (followed by GREEN) per task.

The library contract identity uses the parent session as source basis; task/run identity and actual producer agent/session are recorded separately. Native tool results and direct trusted host checks are distinguished. The host assigns fresh reserved child ids before activation; model arguments cannot assign themselves a role or task. Capture uses the final immutable native tools/result event, not model summaries. No independent Goal lifecycle or permit replay is introduced. Evidence is intentionally in-memory for a live run; native sessions retain their own tool history, but interrupted Harness runs are not resumed automatically.

stalegreen supplies fingerprint computation/comparison, not its advisory claim-blocking plugin. Its unknown-fingerprint fallback is not accepted. The upstream verification library handles evidence binding and gates; compact host receipts preserve freshness and ordering without another receipt database. Ordinary acceptance covers tracked and nonignored paths. A bounded file-identity and timestamp check supplements the upstream Git-content snapshot and rejects hidden index entries. Checks are conservative: later changes invalidate earlier evidence until rechecked. This may cost time on large projects; the real IPM benchmark remains pending.

## Run the validation suites

Run these from `harness-dsh` with Git and a supported Node.js release. The .NET acceptance suite also needs .NET 10 and a native shell. Its NuGet packages and lockfiles are checked in; automated fixtures use only the local feed under `vendor/nuget/` and an isolated package cache. Set `DSH_DOTNET_ACCEPTANCE=1` to include full native .NET repair workflows in `test:native`. Set `DSH_KNOWLEDGE_PYTHON` to the Python executable of an isolated Knowledge MCP installation to add the real MCP test.

```text
npm ci --include=dev --offline
npm test
npm run test:unit
npm run test:mocked
npm run test:library
npm run test:native
npm run test:acceptance
npm run test:provider
npm run test:coverage
```

From a checkout or ZIP download of the branch, run `npm ci --omit=dev --offline` in `harness-dsh` for production. All locked production and development archives are included under `vendor/`. Run `npm ci --include=dev --offline` for the full test environment, including native testkit and coverage, without an npm registry or pre-populated npm cache. See [Windows installation and upgrades](docs/INSTALL-WINDOWS.md) for source ZIP installation, npm package installation, and release packaging. See [the hardened compatibility matrix](https://github.com/Ermak-P/Knowledge-/blob/9e3c58d4682aad81b01d16099e78a717281d0436/harness-dsh/DSH_ACCEPTANCE_REPORT.md#compatibility-matrix) for the previously qualified DSH releases.

### Native smoke (separate disposable profile/project first)

Use the standard native-tool executor preset, not PTC/code mode, unrestricted shell or a profile with third-party plugins that can bypass the host guard. Configure the plugin in a disposable DSH profile with [overlay.example.yml](overlay.example.yml), replacing both absolute paths. For a DSH source checkout use the normal upstream launcher, e.g.:

```powershell
pnpm dsh web --patch C:/Temp/harness-dsh-overlay.yml
```

From `harness-dsh`, use `node --input-type=module -e "import {copyOfflineDotnetFixture} from './tests/fixtures/offline-dotnet.ts'; copyOfflineDotnetFixture(process.argv[1])" <workspace>` to populate the disposable Git workspace and its local-only NuGet configuration; then commit a baseline. No installer is provided. Open a native DSH session whose cwd is inside that repo, with the local llama.cpp model configured in DSH. Ask for a specific small behavior change and explicitly mention using harness_run. Verify:

1. Planning produces exact paths and acceptance criteria; no root writes outside harness_run.
2. Coding and Testing receive separate sessions with their role labels; forbidden shell/PTC/goal/nested delegation, out-of-scope paths, test/production cross-writes and unknown MCP tools are denied.
3. Native harness_run_check results and direct host checks yield actual evidence; task-level failures repair only the affected task; no missing or stale evidence passes.
4. Force a failing test, no discovered tests, a timeout and cancellation separately; inspect BLOCKED/CANCELLED and disposal; no success claim from the actual harness_run result.
5. Exercise a TDD task with an expected failing test, same test inputs GREEN, optional refactor and re-test.
6. Review actual native trajectory/child sessions and terminal logs; verify current task/phase and failure reason. Then explicitly test an existing Knowledge read-only MCP tool in the allowed list. Do not modify Knowledge.
7. Only after these pass, benchmark fingerprint budget and selected build/test commands in a disposable copy of the real .NET project (not the production checkout).

### Watch work pass between agents

The optional `harness-dsh-handoffs` entry in [overlay.example.yml](overlay.example.yml) adds a **⇄ Передача работы** button to DSH Desktop/Web. Keep both engineering and handoff plugin entries pointing to the same installed source directory so they share the same in-process journal. Add the observer entry under an existing `insert` list, or use this separate insertion once:

```yaml
- insert:
    - id: harness-dsh-handoffs
      name: 'C:/LLM/Plugins/Harness-DSH/src/handoffs.ts'
```

Fully restart DSH Desktop after enabling the observer, or reload the Web application. Open the panel, then run an actual engineering task through `harness_run`. A capabilities-only MCP call creates no agent handoffs. The graph starts at Main and appends each actual role activation: Planning, Coding, Testing, Verification and Reviewing. Repeated roles appear as separate nodes, so repair can visibly go Verification -> Coding -> Testing -> Verification. Optional or unnecessary roles are not invented. A host-only check updates the phase without pretending a new agent ran.

The active role is highlighted. Arrows show work passing between roles under the Harness controller; they do not claim direct agent-to-agent messages. Each handoff retains the child session id, task, attempt, available repair reason, role result and elapsed time. Choose a run from the dropdown to inspect its history; the newest run is followed until you select an older one. Agent verdicts are separate from the overall Harness result, which becomes COMPLETED only after the real lifecycle result and cleanup succeed. Failure and user cancellation retain their actual terminal states.

The observer reads host facts only: it registers no model tools, injects no model prompts, creates no agents and performs no extra model requests. It uses DSH 0.2.3-alpha.2's public `webServer.register` and `webserver/index-inject` APIs, an isolated plugin-owned Shadow DOM panel, and a read-only route guarded by an opaque page capability. Polling runs once per second only while the panel is open and the page is visible; unchanged revisions return 304 without cloning or sending the journal. Requests time out after five seconds. No task files, build permissions or MCP permissions are changed.

History is in memory: the last eight runs and last 256 role activations per run are retained, with truncation identified. Reloading the page can recover retained host history; restarting or reloading the engineering module may lose it. This is a live view, not durable audit storage.

Validation: Node tests cover actual engineering-to-journal integration using native-service doubles, repeated roles/repair, cancellation, bounds, final-state separation, the real HTTP response path, capability checks, conditional reads and route disposal. Browser rendering and native Windows Desktop integration remain unverified in this environment (no usable Chromium executable). On Windows, verify button appearance, live highlighting, repair history and a cancelled run before using it as your normal work view. The UI supplements the existing Subagents and Trajectory views.

### Knowledge read-only access and IPM smoke check

The `readOnlyTools` list in [overlay.example.yml](overlay.example.yml) permits the five reviewed Knowledge read tools: capabilities, context, claim lookup, evidence lookup and instructions. Copy that list into the engineering plugin's `config` in your active profile's `cordis.patch.yml`, keeping `readOnlyTools` at the same indentation as `presets`. This list permits existing MCP tools; register the Knowledge MCP client separately with `serverName: knowledge`. Scan, plan, candidate submission and Confluence collection are not added to the allowlist.

For the existing IPM database, set the engineering plugin's `workspace` and the Knowledge MCP client's `cwd` to `C:/Git/IPM`. Preserve the example's disposable workspace when qualifying a separate test project. Fully restart DSH Desktop, open a new session in `C:/Git/IPM`, then send this bounded read-only check:

```text
Проверь чтение существующей базы Knowledge проекта IPM.

Один раз вызови mcp__knowledge__knowledge_context с аргументами:
{
  "task": "Архитектура IPM: основные компоненты, их ответственность и связи",
  "max_bytes": 12000,
  "max_items": 5
}

Покажи полученные сведения и ссылки или идентификаторы
подтверждающих записей, если они есть в ответе.

Если инструмент отсутствует, вызов запрещён, вернёт ошибку
или пустой результат — сообщи об этом и остановись.
Не запускай инициализацию, сканирование, PowerShell
и самостоятельную диагностику.
```

A successful `knowledge_capabilities` call confirms connection and discovery only. This context check verifies access to existing project knowledge; an empty response does not establish that architectural knowledge is present.

### Conservative restrictions and open items

- The plugin is deliberately restricted to the configured Git workspace and native standard tool execution. It does not claim an OS security boundary against arbitrary plugin code, external processes, or test/build code itself. PTC direct effects and Windows sandbox completeness need live qualification. Use native read/edit/write; apply_patch, arbitrary shell, dynamic subagents and mutating MCP tools are denied in scope. All role-specific writes must be listed by Planning and pass path/symlink and test-directory guards. Build-control and Git scope-control files require separate approval.
- The exact `mcp__knowledge__knowledge_capabilities` discovery tool is allowed for managed agents before and during a task, including when `readOnlyTools` is omitted or empty. This only permits an already-connected tool; it does not connect Knowledge, call it automatically, initialize a project or enable capture. Set `readOnlyTools` only to additional exact, reviewed native MCP public names (`mcp__server__tool`). Other Knowledge reads and all mutating MCP tools remain blocked unless explicitly allowed. The underlying DSH and Knowledge access policies still apply.
- .NET checks use installed dotnet, explicit existing solution/project and selected test projects; final gate revalidates all mandatory plan checks. No forced scan of ignored files or automatic full-repo suite beyond the agreed plan. Zero tests, skipped required tests, missing/invalid TRX, infrastructure/timeout/cancel are unverified. Older .NET Framework/MSBuild-only projects and unusual TRX formats need validation.
- Testing performs qualitative coverage and assertion review; measured coverage collection is not enabled automatically. TDD freezes planned test files and relevant test/build configuration, checks actual failing identities, case counts and approved RED causes, and rejects changed frozen inputs. Existing baseline failures are not silently accepted as GREEN. No worktrees.
- Automatic acceptance only in this candidate; manual approval UI was optional and is not added. No automatic replay/recovery, aggregate token meter, external status service or dashboard. Main must report the actual harness_run status, not its own claim.
- Native shell checks write TRX to a temporary directory and use the native sandbox root grant when required. A missing grant or failed sandbox check blocks the task.
- Fingerprinting fails closed when a snapshot exceeds its budget (five seconds by default). Keep all build and test inputs in fingerprint scope and avoid external writers. There is no cross-process workspace lock. Semantic review is independent model judgement anchored to actual read calls, not a formal proof.
- Final review receives bounded HEAD diff and baseline-changed planned paths; a dirty pre-existing diff may include user edits. Full persistent audit/replay, measured coverage and a native Windows qualification are not claimed.

## Upstream references

- [DSH 4b399c39](https://github.com/deepseek-ai/deepseek-harness/tree/4b399c39a6d1479cd84ca591b4d7c88e24d38a96) — native subagent startActivation, tools.guard, tools/result, shell.execute(...).result(), sandbox policy.
- [dsh-verification f7828e9](https://github.com/bpc-oss/dsh-verification/tree/f7828e9b77095e570eefe221f7e48bfbf44a3944) — Apache-2.0 library exports and exact binder.
- [stalegreen 9e4cbca](https://github.com/pavangupta352/stalegreen/tree/9e4cbca4787558ea739c2e4ae9cc8314cdc9c173) — MIT public fingerprint library.
- [dsh-reprolab bdf332e](https://github.com/yuttfu/dsh-reprolab/tree/bdf332e37b19fbe50e2377ad8911e6d600d44d30) — MIT pure verifiers, retained notice.

## CI isolation

Existing workflows at the branch baseline do not match feature/deepseek-harness push. No workflows changed, no PR to main, no legacy test dispatch. Do not open a PR targeting main before reviewing its P4 workflow trigger.

### Interactive planning continuation

`planApproval` accepts `auto` (default), `always` or `on-request`. In `auto`, a successfully validated/reviewed plan continues without a confirmation token. In `on-request`, prefix a change request with `PLAN APPROVAL:` to request approval. When the plugin returns a pending plan or clarification, copy its exact command into a direct user message: `APPROVE <token>`, `REVISE <token> <changes>`, `ANSWER <token> <answers>`, `REJECT <token>` or `CANCEL <token>`. Unrelated messages do not continue or overwrite pending work. Tokens are session-scoped, single-use and invalid after plugin reload or session disposal. A changed workspace invalidates approval. Pending state is in memory; there is no active worker or workspace lock solely while waiting. Native interactive UI and the complete native acceptance scenario still require validation.

Blocked runs return a bounded reason, run identifier, failed stage and diagnostic classification where available. A validated plan is retained in blocked/completed results; successful task entries include the TDD selection, actual RED status (null when not applicable), and final verification/review status. An unrelated continuation message repeats the pending approval plan and commands. `retrySafe` never authorizes an automatic same-turn retry. The managed root guard denies further discovery or execution in the same failed user turn (direct user communication remains possible); submit a new request after correcting the failure. A retained workspace lock requires manual recovery only after confirming that all modifying processes have stopped. Fingerprint unavailability before a read-only delegation prevents launching that agent.

Run `npm run benchmark:fingerprint:scale` for disposable 100/1k/10k/40k tracked-file fixtures in clean and dirty states, or `npm run benchmark:fingerprint:scale -- 1000,10000 5 60000` for a shorter run. The script reports environment metadata, actual Git call counts, and first-run and repeated-sample timings. The benchmark removes the fixtures afterward. The qualification guide includes exact baseline comparisons and read-only timings for an existing repository. [Fingerprint qualification](docs/FINGERPRINT_QUALIFICATION.md)

### Fingerprint timeout recovery and diagnostics

`fingerprintBudgetMs` bounds one complete fingerprint attempt (default 60000 ms). `fingerprintRecoveryBudgetMs` defaults to the larger of 30000 ms and the primary budget; set it to `0` to disable recovery or to an integer between the primary budget and 60000 ms. At most once per run, a confirmed timeout triggers a completely new fingerprint using the same strategy and the recovery budget. If successful, subsequent snapshots in that run use the recovery budget; no earlier fingerprint, partial seal, or model response is reused. The first attempt plus its one retry can consume the sum of both budgets. Permission, Git index, ignored input, concurrent-change, cancellation, lock loss and malformed helper failures do not authorize a retry. No extra LLM call is introduced. This is a bounded recovery, not a guarantee of success on every workspace.

Blocked results include the configured/effective budgets, strategy, attempt counts, most recent attempt and most recent failed attempt (phase, operation, elapsed and remaining budget, Git/content/native timings, reason). Failed attempts are logged even without `fingerprintMetrics: true`; detailed successful attempts remain opt-in. No file contents are included in the metrics. A timeout in native Windows must still be reproduced on the actual workspace to establish the underlying performance cause. The root tool description prioritizes immediate routing before discovery; the guard remains authoritative, but a model can still attempt a denied native tool call.

### Selecting the workspace fingerprint strategy

Set `fingerprintStrategy: directory` in the engineering plugin's config to opt in to the fastest measured Windows x64 NTFS implementation. `auto` remains the default and preserves the existing portable behavior. Other accepted values are `legacy`, `native`, `combined`, and `parallel`. An explicitly selected native mode fails closed when its executable or filesystem is unsupported; use `auto` for other platforms. Enable `fingerprintMetrics: true` to inspect the actual strategy and timing in run logs. Validate on a disposable copy of the real workspace before enabling the directory strategy in production. `DSH_FINGERPRINT_STRATEGY=directory` can select it in the native engineering tests. See [FINGERPRINT_QUALIFICATION.md](docs/FINGERPRINT_QUALIFICATION.md).

### Protected files, greenfield TDD and Planning hints

In `planApproval: auto`, the exact protected-file list of the successfully reviewed plan is authorized automatically, after a fresh workspace fingerprint matches the plan snapshot. No extra paths can be authorized by Testing preparation. In `always` and `on-request`, protected files still require a matching direct-user `APPROVE <token>`; a changed workspace invalidates acceptance. All role, path, shared solution and frozen RED safeguards remain in force.

New project targets must be explicitly declared in the current or a preceding task's file scope. For greenfield TDD the host permits a separate compile-only Coding scaffold before RED when the build target is absent, and applies approved controls before RED. A truly absent declared test project has an empty historical baseline (not a claimed passing test). Testing creates the test project and actual failing assertions; missing TRX, compilation failures and unrelated failures are still not valid RED. The ordinary Coding stage cannot change frozen control files after RED. Actual GREEN and independent review remain mandatory. The scaffold may require one extra Coding activation only when necessary.

Planning accepts Windows separators in model-returned relative path fields and canonicalizes them before freezing the task; malformed, absolute, drive-relative, traversal and duplicate normalized scopes remain rejected. The existing workspace, Git and protected-control checks still apply. Clear imperative code-change requests route root discovery to Planning before the first run; ambiguous/read-only questions keep read access. This optimization is a bounded intent heuristic, not an authorization mechanism. Planning, Testing and Reviewing explicitly require executable behavior tests at the public entry point, including relevant error paths and signed fractional inputs; a file-existence check is never proof of file contents. Coverage still depends on the actual generated tests and independent review, not on a prompt or a claimed percentage.

Planning receives at most eight ranked test-project hints, while full discovery is retained for trusted path validation. Duplicate successful native discovery calls are denied, and large reads must be paged. Native grep/glob retain their DSH output limits; generation of session titles belongs to the native host and is not changed by this plugin.

### Windows .NET process-tree cancellation

Windows x64 checks use the checked-in 5.5 KiB `src/native/dotnet-job-win-x64.exe` (source: `src/native/dotnet-job-win.c`), launched through the existing native PowerShell shell and its sandbox policy. The Windows 10+ creation-time Job Object attribute places the suspended .NET process in a private kill-on-close job before any user code runs; no breakaway flags, global PID/name kills, shell substitution, or additional runtime package are used. Only its three standard handles are inherited. The native helper monitors its shell parent and the check's cancellation marker, terminates its owned job on abort or timeout, and emits completion only after the job's active process count is zero. The host retains the existing executor timeout cap and allows a bounded cleanup interval before invoking the native shell abort watchdog. The actual check cannot pass on missing or invalid completion evidence. If the job armed but cleanup cannot be confirmed, Harness retains the workspace lock and diagnostic temp directory, aborts the run, and reports blocked. Do not remove this lock until the specific processes have been confirmed stopped. Windows non-x64 and providers that disallow the nested job or its native executable fail closed; Linux continues using the native DSH shell. No Sandbox policy is weakened.

The acceptance test retains the independent check that the actual .NET test-host PID exits and now also requires a confirmed cancellation result before the fixture's own timeout. The protocol's mocked tests run in `npm test` and `npm run test:unit`. The native helper was cross-compiled with Clang/LLD and its PE imports and Git blob/checksum were checked; native Windows execution, including the Desktop sandbox variant, must be qualified on Windows. To rebuild with Clang and lld-link on PATH, run `node scripts/build-dotnet-job-win.mjs <output.exe>`. A different compiler may produce a different binary hash; review the binary and update both the checked-in checksum and runtime pin only with passing native acceptance.

### Low-overhead agent execution

Planning may provide concise task-specific discovery context (framework, test conventions, reference paths), aiming for at most 600 characters and avoiding repetition of the task contract. This is optional advisory information; the host bounds it to 2,000 UTF-16 code units, retaining the beginning and end with a truncation marker, without rejecting an otherwise valid plan or requesting another LLM response. The bounded context is preserved through approval. Children receive the frozen task scope and criteria, not a duplicate of the host evidence contract. Successful identical native discovery is denied within each activation until a successful mutation invalidates the local read history. Large reads require bounded line ranges across roles. RED test authoring and compile-only scaffolding cannot launch redundant acceptance checks: the trusted host performs the baseline, RED and GREEN. Unverified check summaries are bounded and reported instead of hiding the infrastructure cause. Native tool visibility outside this plugin depends on the DSH preset; the existing authorization guard remains authoritative. Managed subagents request reasoningEffort: off by default only when the exact parent route advertises that effort; otherwise the override is omitted. Set subagentReasoningEffort: inherit only to restore normal route inheritance. This does not control Main or guarantee that a provider actually stops generating reasoning; configure the model/server as described below. Hash-only validation accepts legal Git filenames that are unsafe in shell arguments without relaxing write/command, symlink or workspace escape protection. Actual Windows model latency and end-to-end improvement must be measured on the target workspace.

Per-activation `[harness-dsh-agent]` records report elapsed wall time (including cleanup), tool result counts and string-valued discovery result characters, without recording file contents. These are distinct from provider token usage; compare them alongside provider/session telemetry. RED/green verification and baseline have explicit stage names in diagnostics.

Windows job control paths are canonicalized and the specific control directory is registered as a writable root within the already granted temporary directory. The supervisor receives the canonical Windows path. Only on infrastructure exit 125, the same native PowerShell invocation probes create/write/delete and reports any native exception. Successful checks pay no probe overhead; the original supervisor exit code is preserved. This does not disable sandbox enforcement or retry with elevated permissions. If the probe succeeds but the supervisor cannot arm, its failure is still fail-closed. Native Desktop sandbox qualification is required.

### Windows Desktop workspace-write scratch

The native shell may deny writes to `%TEMP%` despite temporary writable-root registration. On Windows the verifier first selects a fresh unique subdirectory under an already Git-ignored project or root `TestResults` directory, or project `obj` as a last resort. Git checks ignore rules in one batch and checks tracked overlap; symlinks/junctions are not followed, and no ignore rules or sandbox permissions are changed. The same native shell and Job Object cancellation protocol remain mandatory. A sandboxed Windows run with no safe ignored directory blocks before launching .NET. Unsandboxed standalone tests may fall back to the OS temp directory. An unconfirmed cleanup still retains the unique scratch and workspace lock. Completed checks remove only their own scratch. The new path policy is covered by portable real Git/filesystem tests; native Desktop sandbox execution must be confirmed on Windows. Unfiltered recursive glob patterns are denied, and blocked root responses are instructed not to repeat the full plan or fingerprint log.

If native Windows `workspace-write` denies control-file creation even within a Git-ignored workspace directory, the verifier reports a filesystem-access failure. The remaining cause must be diagnosed against the actual native sandbox token and directory ACL/inheritance; the plugin does not modify ACLs or relax confinement. A blocked engineering turn no longer permits speculative repository reads. Native read-only diagnostics remain available in a new direct read-only user turn. The agent is instructed to report the failure immediately; the guard does not control provider reasoning or guarantee that the model will refrain from attempting denied calls.

### Thinking OFF (local llama.cpp)

Every managed child activation, including repairs, checks the live parent route's model metadata and supplies `agentOptions: { reasoningEffort: 'off' }` only when the route advertises off. DSH 0.2.3-alpha.2 supports this override on the in-process spawn provider. Provider and model remain inherited; no additional model calls are introduced. Optional `subagentReasoningEffort: 'off'` is the default; `inherit` restores the original behavior. Models without an advertised off capability, such as hand-declared local GGUF routes, automatically inherit the parent's selection with no explicit override. Disable thinking on the server for such routes. No speculative model calls or activation retries are used. Actual metadata resolution failures still surface.

Main is created by DSH itself. For a llama.cpp build that supports them, launch with `--reasoning off --reasoning-budget 0` and set `LLAMA_ARG_CHAT_TEMPLATE_KWARGS` to `{"enable_thinking":false}` in the launching PowerShell session. For template-compatible Qwen routes in `@deepseek-ai/dsh-llm-pi-ai` 0.2.3-alpha.2, set `compat: { thinkingFormat: 'qwen-chat-template', chatTemplateKwargs: { enable_thinking: false } }`. Use `reasoningEfforts: { off: 'off', low: 'low' }` for a route that offers both levels and select `off` for Main. The HTTP transport test checks that this profile sends `chat_template_kwargs.enable_thinking: false`. Verify the requests and session logs from the installed model and DSH profile.

### Plan consistency and scaffold isolation

An existing solution build target does not imply permission to modify it. A protected-file semantic review requires explicit ownership in the task; inconsistent plans receive at most one read-only correction before approval or mutation. Protected changes still require exact direct-user approval. Planning must avoid unrequested solution registration. Scaffold receives only its actual writable production paths and future build/test criteria; final review criteria remain in the immutable host task and are checked later. Scaffold does not inspect an unassigned solution or scan broad trees for props/solutions; exact reference project/props reads remain allowed. Normal execution introduces no additional LLM calls, and a failed correction blocks before writes.

A new, explicitly planned `*Tests.csproj` in `testFiles` is also a legal build criterion target. Missing build/test targets identify the exact task, criterion and path and can receive the same single pre-write plan correction. Blocked plan-scope results are distinguished from fingerprint timeouts; the root must report the actual reason without inventing clarification requests.

### Pre-RED compiler diagnostics

New production scaffold projects receive one trusted compile check before baseline/test authoring. Located C# compiler errors exclusively within scaffold scope may receive one compile-only repair. RED without fresh TRX preserves bounded SDK output and exit code. Located C# compilation defects exclusively within planned test files may receive one pre-RED repair; restore failures, missing metadata with no source location, external errors, cancellation, unverified cleanup and unexpected real test failures remain blocked. The successful RED gate still requires real TRX and expected failing tests; no changes to production or frozen tests are permitted by the RED repair. Exact observed mismatch details are reported rather than silently accepting a different failure. No extra LLM calls on the successful path; new scaffold projects incur one actual build before test authoring.

### Greenfield project layout

Before any writes, new test projects must have planned C# test source files and must not share or nest planned production project directories. SDK default recursive Compile items and the role-based write guard make these layouts unsafe without an explicit alternative project structure. The validator reports both layout defects together and uses the existing single bounded Planning correction. Existing test project classification and write boundaries are unchanged. Bare `*` glob is denied because DSH basename glob searches recursively.

### Native sandbox and role visibility

On native Windows sandbox runs the host performs a short create/write/delete probe in the workspace root and existing root TestResults before Planning. After plan approval, it probes existing ancestors of declared paths and existing TestResults/obj directories before implementation. These probes use the existing native session policy, random exclusive filenames, a bounded timeout, and no ACL changes, grants or LLM calls. A passing ancestor probe does not guarantee future child-directory inheritance or SDK process execution; the actual job supervisor remains authoritative. The failing directory and native error are reported. On other platforms or standalone shells without a declared sandbox mode, probes are skipped. During serial agent/created, read-only children receive a scoped global-tool allowlist; the execution guard remains in force and structured_output remains scope-local. Correction shares only complete bounded successful discovery from the same verified fingerprint, never error results, and strips recognizable denied-operation lines from advisory plan context (raw audit logs remain intact).

### Planning prompt and Knowledge timeout protection

The role instruction table is validated when engineering mounts. A child role receives the actual string instructions, never an accidental arithmetic result such as `NaN`. Read-only visibility masks are derived from the child agent's actual scoped tool catalogue, including native tools inherited from its preset. Scope-local structured output is retained; any scope-local mutation tool that cannot be hidden blocks read-only activation. Verification is read-only and cannot execute checks; Scaffold, Testing before Freeze, and Coding may execute only their assigned controlled checks. Local repository discovery is primary. Optional Knowledge MCP calls from managed children use a configurable `knowledgeReadTimeoutMs` (default 8000, 1000–60000); a timeout opens a circuit for the current engineering run. Subsequent Knowledge reads are denied before dispatch; local discovery remains available. Caller cancellation is preserved and the DSH dispatch wrapper awaits tool settlement. Invalid mixed tasks and clarification get at most one Planning correction; tentative tasks never execute with unresolved questions. Successful writes invalidate both successful and denied discovery caches.

### RED intent and authoring tool visibility

A RED pass must identify the actual failing tests by runner identity and executed case count. Only production NotImplementedException and genuine FluentAssertions assertion failures qualify, subject to independent behavioral review. Exact exception-message predictions are not required. Invalid intent receives at most one read-only RED-contract correction before the host runs tests. It does not consume the separate single compile-repair allowance, does not modify tests, and does not infer expectations from observed failures. If the corrected contract is still invalid, execution stops before RED and Coding. Actual fresh TRX matching and frozen inputs remain mandatory. All managed child roles use scoped capability visibility, including Coding and Testing; authoring keeps read/edit/write and eligible frozen checks, but hides unrestricted shell and unassigned tools. Exact successful Planning reference paths are passed to authoring roles to avoid guessing locations.

### SDK diagnostic priority

Failed trusted test checks report TRX availability, process flags, distinct warning counts and actual SDK errors before warning samples. NU1900 warnings alone do not establish a restore failure. The native check requests a bounded 256 KiB stdout capture and does not auto-repair from truncated compiler output. No NuGet audit, package source, sandbox or TDD evidence policy is relaxed. Testing must independently recompute expected values before declaring RED.

### Shared scaffold API and bounded pre-RED repair

Scaffold receives semantic criteria for its assigned files as API-shape requirements, without treating them as completed review or permitting behavior implementation. Planning specifies testable signatures and Testing reads actual stubs. A trusted complete CS0117-only compiler failure in planned test files of a genuinely new test project can trigger one narrow Coding scaffold repair before RED, restricted to C# sources scaffolded in that run. The existing expected failures and test patch stay unchanged; a fresh fingerprint proves all other inputs unchanged. An existing test project's historical baseline is never rebased. Actual RED and GREEN remain mandatory. No additional LLM calls on success.

### Windows VSTest host compatibility

Windows trusted test checks pass `-- RunConfiguration.DotNetHostPath=<resolved dotnet application>` (case-sensitive setting). The existing PowerShell application lookup supplies both the job supervisor's executable and this single runsettings argument, including installations whose paths contain spaces. VSTest can load `testhost.dll` through that same .NET host instead of launching a generated `testhost.exe` with an inherited integrity label. Baseline, RED, GREEN and final trusted test checks share this command. Build commands and non-Windows checks are unchanged. The native DSH policy, process token, nested Job Object, cancellation, fresh TRX and fingerprint checks are unchanged; no ACL edits, permission elevation, extra LLM calls or external runner are used. This is for the VSTest runner, not an added Microsoft.Testing.Platform integration. Native Windows Desktop sandbox acceptance is still required.

### Existing RED recovery

An interrupted TDD task with existing failing tests does not need artificial new failures. The host obtains a fresh trusted baseline, records bounded failure messages, the test/control digest, command hash and test inventory, and supplies observed failure evidence to Testing. Recovery requires Testing to independently confirm relevance and coverage, account for every uniquely named baseline failure, preserve the test inputs, and reproduce the same failures and inventory in a second trusted RED check. Missing evidence, changed test inputs, mixed new/recovery expectations, changed failure messages, or infrastructure errors cannot validate recovery. GREEN must execute every RED test and pass with unchanged frozen test/control inputs. No prior session log or model prediction alone constitutes trusted evidence.

The native DSH session policy remains user-selected. Explicit full-access sessions use ordinary private temporary scratch and do not register sandbox grants or run a confinement preflight. Confined sessions retain their policy checks. Harness tool/path guards, approval requirements, trusted TRX, workspace fingerprints and Windows job cleanup still apply; tool guards are not an operating-system security boundary. Native Desktop qualification remains necessary.


### Pre-RED test quality and evidence-driven correction

Before trusted RED, the host inspects only assigned C# test sources for common weak assertion patterns: broad `Exception` expectations, exact equality on non-binary floating-point literals, bare numeric substring assertions, and decimal stream input without an explicit culture marker. These bounded pattern checks are not a C# parser or a proof of semantic coverage. Testing must use the actual API contract, justify tolerances, assert complete numeric results, and pin/restore culture. Quality findings permit bounded scoped test-source repair (see receiver-aware Quality Gate below); the host fingerprints everything outside the exact writable C# test paths, and no project/control/production edits are permitted during this repair. Existing unfinished tests with known quality defects go directly to this repair. A fresh baseline may replace the earlier one only with unchanged production and command, preserved inventory and preserved original failure messages.

The host checks missing, unexpectedly passing and unexpected-failure identities using trusted TRX results. An invalid selector may receive a bounded read-only correction using actual evidence; new RED rejects unsupported exception/assertion causes rather than comparing exact error text. Outcome defects in a new/clean-baseline task may receive one scoped source repair; every originally expected failing name and all previously executed test rows must remain present. The host reruns RED; a prediction or corrected contract alone cannot authorize Coding. Fully passing runs, incomplete evidence, infrastructure failures, cancellation, and exhausted repair limits cannot authorize Coding. GREEN must still pass with the frozen test inputs and full RED inventory. The normal successful path adds no agent calls; repair calls are conditional and bounded. Native Windows and performance qualification remain separate from mocked lifecycle and controller tests.


### GREEN repair, recovery and no-progress handling

Coding receives one explicit stage prompt (scaffold, implementation, repair or refactor). After confirmed RED it must implement behavior, not report scaffold completion. Actual GREEN test failures are reported from trusted TRX rows with names, assertion messages, counts, and a deterministic order-independent signature over the full parsed failure set. The repair prompt carries these observations as data, and final blocked results retain the last failure. Diagnostic previews are bounded; omitted rows are counted. The controller does not guess causes from an assertion.

A cheap digest of assigned production inputs detects no-op Coding attempts. After a freshly confirmed RED, an initial no-op can receive one targeted repair instruction without rerunning tests. A no-op with an already known failure stops. Two consecutive GREEN failures with the same signature stop early even if Coding changed files; changed failure signatures remain subject to the normal bounded repair count. On recovery of a previously interrupted implementation, a fresh reproduced RED supplies actual observed failures to the first Coding repair. Prior archived logs alone cannot authorize recovery.

The quality gate recognizes common MSTest error assertions from the Calculator trace: nonzero exit plus absence of echoed input, and error strings tested only for null. A positive diagnostic assertion is required in these recognized cases; Testing and Reviewing still judge whether it is meaningful for the requested behavior. No C# semantic analyzer or new package dependency is introduced.

An unchanged optional refactor does not rerun GREEN; the final gate still checks live evidence. The immediately preceding trusted GREEN fingerprint may be used only as an advisory snapshot to schedule missing build or semantic checks, avoiding an extra fingerprint pair in that case. No advisory verdict accepts the task or replaces the fresh final gate. Later trusted test refreshes enforce the frozen RED command, input digest and inventory too. Native Windows qualification and end-to-end speed measurements remain separate from mocked regression scenarios.


### Receiver-aware Quality Gate and bounded quality progress

Numeric `Contain("4")` is a hard finding only for a recognized string receiver; exact collection membership after the BCL `Split` is allowed, and unknown/custom return types are left to the compiler and semantic review. Testing receives common NUnit, MSTest and FluentAssertions assertion recipes based on BCL line splitting, with explicit instructions not to invent extension methods (including `ContainLine` and `SplitLines`). Compilation remains authoritative for installed API availability. The error checks recognize weak prompt-only assertions, and culture checks inspect individual decimal console-input scenarios rather than accepting a fixture used only by an unrelated test. These remain bounded source-pattern checks, not semantic C# analysis; Testing and Reviewing must confirm actual meaningful error content and culture application.

Quality repair now permits up to two rounds when earlier findings demonstrably decrease, identified by file, test method and finding kind/count (line movement alone is not progress). A separate, one-time compilation repair is performed in scoped RED-repair mode, with the existing outside-scope fingerprint guard, preserving expected failures and restricting edits to assigned C# test sources. The overall pre-RED loop is bounded to seven iterations; no unresolved quality finding or compilation error permits Coding. Scaffold explicitly requires imports for types such as System.IO.TextReader and System.IO.TextWriter unless implicit usings are verified. Related compiler corrections should be consolidated per file. Native compiler/API and end-to-end performance validation must still be run in the target environment.


### Role-owned checks and bounded planning

Planning is read-only. Submit a compact plan once; invalid output receives diagnostics in the same active session (bounded), and at most two Planning activations are allowed. Host independently validates final scope and contracts. Refactoring is only an explicitly planned operation, never inferred from file count or retry count. The normal authoring roles must finish their own build/test corrections before returning; Host retains the final authority, scope protections and frozen tests.

### Semantic-only Verification and trusted check reuse

Verification receives a stage-specific task projection containing only `review` criteria, exact expected IDs and semantic findings. Its response must contain each expected ID once, no other ID, observed paths including the criterion target, and an overall verdict consistent with the individual verdicts. One read-only correction is allowed for an invalid response; no partial semantic evidence is recorded. The verifier must independently read its evidence paths again during correction. Missing, unexpected and duplicate IDs and missing observations are reported as semantic verdict contract errors, not SDK failures. The verifier cannot invoke `harness_run_check` or submit deterministic acceptance evidence.

Scaffold, Testing and Coding may request at most four test checks and eight checks in total per activation, including cache hits; Scaffold is build-only. Ordinary compiler/test failures remain feedback for the current author, not a forced agent restart. Infrastructure/evidence failures halt further mutation. These are diagnostic requests, not the mandatory host checks. A denied request does not launch a process. Only a matching immutable tool-result receipt from the current run and task can be reused, for the same frozen criterion and session policy mode, after a new complete workspace fingerprint matches the original check. Stale, cancelled, unverified or inconsistent results are not reused. Full test results are retained privately for GREEN, which still validates the frozen test digest, command and executed test inventory before recording acceptance evidence; raw Coding test passes do not satisfy TDD acceptance. RED and baseline always use actual checks, never these receipts. A replaced tool result cannot populate the receipt cache. No cross-run or disk cache is introduced.

The last trusted deterministic result can be used as an advisory snapshot to schedule missing semantic work without another fingerprint pair. Acceptance still requires a live independent gate after the read-only role. Boundary/error behavior, locale-sensitive parsing and user-facing interaction must be assessed against actual requirements; do not introduce unstated features or arbitrary message text. Native Windows and real SDK performance measurements remain separate from isolated regression checks.


### Agent generation progress and bounded recovery

Each assigned child has a local progress monitor on the documented DSH `agent/assistant-stream` feed. Ordinary text and reasoning deltas both count toward a default limit of 8192 UTF-16 code units per uninterrupted generation (not an exact token count). Repeated deliberation markers can stop a generation earlier, after 24 occurrences and at least 2048 characters. Tool argument deltas do not count as prose. Completed tool calls and a new model attempt reset the continuous-text counter. Tool results, successful/failed operations, successful writes, provider-settled token usage (when available), stream counts and elapsed time are logged as structured agent telemetry.

Role-specific `agentOptions.maxTokens` defaults per model response are Planning 4096, Coding 8192, Testing 8192, Verification 4096 and Reviewing 4096. These are configurable via `roleOutputLimits` (mapping of role names to positive caps, 512–32768); `agentTextLimit` accepts 2048–131072 code units. The normal route and reasoning-effort policy are preserved. If the installed DSH does not deliver live assistant frames, the provider cap and max-tokens recovery remain the fallback; no token-accurate live accounting is assumed.

For a watchdog stop or native `max-tokens` result only, dispose the interrupted child and await outstanding checks/evidence before at most one fresh activation with the original role, task, schema and permissions. The new prompt tells the child to inspect existing assigned files and preserve valid partial work. Cancellation by the caller, unrelated provider failures, stale read-only snapshots, or unconfirmed teardown must not trigger another agent. A second interruption blocks the run; no incomplete output or test evidence authorizes progression. Successful runs add no extra model calls.

Testing uses separate concise RED, RED-contract, RED-repair and normal coverage prompts. New test projects and sources should be written incrementally as soon as their contracts are known; trusted RED/GREEN and frozen-file guards remain unchanged. Planning and subsequent agents hand off bounded literal project convention facts from actual observed project/props/targets files, with source paths. The host rereads only these small files to invalidate changed facts before reuse; these are not evaluated MSBuild properties. No NuGet credentials or source URLs are forwarded. Native DSH streaming, cap enforcement, teardown and end-to-end speed require qualification on the installed Desktop version; isolated regression tests do not establish that qualification.


### Compiler cause routing and parameterized RED contracts

A located test compilation error is not automatically a missing production API. For CS0117, the host inspects bounded lexical facts from assigned C# sources and the reported source line. An existing qualified member, including namespace/type shadowing, routes to scoped Testing repair. A production scaffold repair is eligible only for a new project, an explicitly planned qualified missing member, a matching global-qualified call, and the exact assigned scaffold source. Ambiguous declarations and unproven causes do not authorize production changes. This is a conservative lexical hint, not Roslyn semantic binding; the real compiler remains authoritative. Planning specifies qualified API names and Testing receives source-attributed public API facts. A repair that leaves assigned source hashes unchanged cannot trigger recompilation; existing workspace and frozen-test guards remain in force.

For a genuinely new RED with a clean baseline, an expectedFailures entry may specify `name: "Namespace.TestClass.Method"`, `caseCount: 14`, without requiring a predicted message. The host joins TRX result test IDs to actual TestDefinitions method identities, requires exactly the declared number of executed failed rows and verifies their allowed RED causes, and rejects overlapping selectors or missing metadata. Ordinary exact display-name entries and exact existing-RED recovery remain supported. GREEN must preserve the frozen method/display inventory. No display-name prefix matching or fabricated case outcomes are accepted.

Quality checks recognize common console tuple helpers returning captured text and flag nonempty-only error assertions. Explicit decimal-overflow scenarios with an integer operand exceeding decimal range are identified as parsing rather than arithmetic tests. Unknown helpers and other numeric types still need independent semantic review. Main's blocked-turn guard remains authoritative; its tool description and visibility now reinforce the final-response-only handoff. The bounded check suite is distinct from native Windows SDK and Desktop qualification.


### Console entry-point contract and initial scaffold compilation repair

Before approval or any writing role, an explicit C# console entry-point requirement is checked for recognizable illegal `Main` signatures and prose requiring injected `TextReader`/`TextWriter` parameters on the executable entry point. The bounded read-only Planning correction receives the original validated-shape plan and the specific error. A valid plan keeps an ordinary legal static `Main` (or an equivalent valid executable entry point) and uses a separate testable `Run` or equivalent API for injected I/O. Persistently invalid contracts block; an already approved invalid plan cannot silently be rewritten. Coding must report technically impossible frozen requirements rather than implement a known invalid signature. This narrow lexical contract check is not Roslyn or a comprehensive C# signature validator.

The compiler parser correlates a project-level `CSC : error CS5001` with the unique located `warning CS0028` from the same identified project, deduplicating repeated build diagnostics and retaining both codes/messages and the warning location. Unlocated errors without reliable project/source evidence, ambiguous matches, unrelated unlocated errors, truncated output, and infrastructure errors do not authorize writes. Initial scaffold repair is limited to the exact assigned C# source files implicated by trusted diagnostics, with a single repair attempt. A cheap digest of those sources prevents another SDK build when nothing changed; a successful edit triggers a rebuild of the original production projects, not of a narrowed or substituted command. Normal RED/GREEN evidence requirements remain unchanged.

For standalone utility planning, existing discovered test-project paths in Tools/Utilities/Cli areas are advisory placement hints; no directory is invented or moved, and explicit user paths take precedence. Scaffold receives production-oriented reference paths and fresh literal convention facts without test-package details. It cannot read unrelated test reference projects or whole unassigned central package catalogues; a targeted lookup for an actually needed production package remains permitted. Other roles retain their required reference discovery. Main routes clear short imperative repairs through Harness and receives final-response-only guidance after a blocked result. These changes do not assume that model tool attempts disappear; native DSH and Windows SDK qualification and measured speedup remain separate from isolated regression checks.


### DSH structured-output compatibility and criterion target ownership

DSH Desktop's structured-output schema supports a limited JSON Schema keyword subset. The `expectedFailures.caseCount` schema uses `type: integer` and a description, not unsupported `minimum` or `maximum` keywords. The RED host validator still requires an integer in 1–1024 and checks actual TRX identities and counts. All five engineering output schemas are checked recursively against the supported keyword subset before Planning or any source-writing activation. Unsupported keywords block with their exact schema path and a dedicated compatibility failure class. This local keyword check is not a substitute for native DSH qualification.

Before approving or executing a plan, every file/review criterion target must be an existing path or explicitly included in a current or earlier task's file scope. A later task cannot authorize an earlier review of an absent source. For an unowned missing target (such as `Calculator.cs` omitted from `codingFiles`), the existing bounded read-only Planning correction must add the required source explicitly or correct the criterion to the actual source that owns the API. Existing read-only reference targets are still permitted, and protected control-file approval is unchanged. The host never silently expands write scope.


### Cross-assembly API accessibility before test authoring

A console entry point may remain internal, but a separate test assembly cannot directly call a public member on an inaccessible containing type. The bounded Planning correction rejects recognizable contradictions between the planned internal/file-local type or nonpublic method and direct-test criteria. A distinct public facade or explicitly planned matching friend-assembly declaration is permitted. The host never silently rewrites a frozen contract or grants additional file scope.

For newly scaffolded projects, the pre-Testing gate checks actual bounded source facts (qualified type name, declared access and member access) against the direct-test intent. A proven correctable accessibility defect gets one scoped scaffold repair within the original repair budget; an explicitly incompatible frozen contract or unknown repair authority blocks instead. The original project is rebuilt only after an actual change, and the gate runs again. Missing/ambiguous lexical facts are not proof of accessibility; the real RED compiler remains authoritative. The checker intentionally is not a C# compiler/binder and does not evaluate arbitrary partial types, overloads, conditional compilation, inherited MSBuild settings or signing.

Source-attributed `InternalsVisibleTo` candidates are recognized in assigned C# and project files, matched against the declared test assembly name or conventional project basename. Candidates are not proof of effective compiler binding. A namespace qualification is not an access fix; a friend attribute must not be presumed from convention or added during an unapproved repair. Literal friend-declaration mentions are sealed across the accessibility correction. CS0122 is routed from actual source facts and the reported call; only a proven and authorized production accessibility defect can select Coding. A fresh compiler diagnostic may change the owner from Testing to Coding or vice versa, with at most one repair per owner and the existing frozen-test and workspace guards intact.

Accessibility repairs reuse relevant confirmed project facts and omit unrelated reference projects. In the managed root session, Harness attempts to hide the already-denied inherited `list_agents` tool using the public visibility restriction mechanism; if the Desktop preset exposes it locally and it cannot be masked, the execution guard remains authoritative. Masks are released on disposal. Actual native DSH visibility, effective compiler accessibility and performance still require a Windows Desktop run.


## Architecture qualification (development; not yet Windows Desktop qualified)

See [qualification/ARCHITECTURE.md](qualification/ARCHITECTURE.md) for the upstream audit,
ten-scenario benchmark matrix, current limitations and criteria for replacing lexical analysis
with official SDK APIs.

Run `npm run test:qualification` from the complete checkout with supported Node, .NET 10,
the already installed DSH testkit packages and the checked-in offline fixture feed. This runs
the actual Loader, scripted provider, .NET build/test and SDK probes; required skips/failures
cannot count as qualification. Results and raw qualification evidence are retained in a private
OS temp directory; no installer, new mandatory dependency, registry access or live LLM is needed.
A testkit pass is not the same as installed Windows Desktop qualification.

Optional engineering-plugin config `checkEvidenceDirectory` accepts an existing absolute
directory outside the managed workspace. Raw check logs and TRX may contain confidential data;
retention is off by default, locally bounded per run and never uploaded automatically.
Use `npm run replay:red -- <red-contract-NNNN.json>` to check a retained failed run offline.
This diagnostic replay never replaces fresh RED/GREEN checks.

See [qualification/OPEN-QUESTIONS.md](qualification/OPEN-QUESTIONS.md) for the current gate status, outstanding experiments and open implementation decisions.

Additional local reuse experiments: `npm run probe:upstream`, `npm run probe:msbuild`,
`npm run probe:vstest -- <trusted-offline-fixture-manifest.json>` and
`npm run benchmark:qualification` (38,000 files). See the open-questions register for
manifest requirements, evidence and unresolved gates. These probes are diagnostic only;
no unqualified alternative replaces the production runner or workspace safeguards.


### Evaluated test provenance and qualification exit codes

A trusted VSTest pass/failure is now bound to the actual evaluated MSBuild project, every
declared framework and its canonical TargetPath. The host freezes evaluated Compile,
EmbeddedResource, AdditionalFiles and AnalyzerConfigFiles in RED and checks that contract
through GREEN. External or unsupported evaluated sources and ambiguous/missing framework
outputs fail closed. Evaluation is performed under the existing native DSH policy, with the
same owned Windows job supervisor. This is evaluated project provenance, not proof of all
dynamic/generated/transitive build inputs; the real adapter/enterprise matrix remains a
qualification requirement. Successful tests require a compatible MSBuild SDK supporting
-getProperty/-getItem. See the open-questions register for outstanding compatibility and
performance validation.

Qualification's default full mode returns 1 for failed/blocked stages or 2 if all testkit
stages pass but full architecture acceptance is still unverified. For an explicit development
testkit-only gate run `npm run test:qualification -- --testkit-only`. Independent ordinary
failures are collected; subsequent processes are blocked after unconfirmed timeout cleanup.
No full production qualification is implied by a testkit pass.

Systematic TDD can also collect actual Csc inputs during the host's RED
compilation. See the [qualification and setup guide](qualification/final/README.md)
for the activation settings, offline Windows qualification, and the interrupted
publication recovery procedure.


### Mandatory post-GREEN refactoring assessment

Every TDD task with eligible existing production C# sources receives one fresh
Refactoring activation after independently verified GREEN. Planning's legacy
`refactor` flag is accepted for compatibility but does not control this stage.
Tasks without trusted RED/GREEN or eligible sources do not acquire refactoring
write permissions. A no-op is acceptable: the role must inspect every assigned
source and identify a concrete benefit before making changes.

Refactoring uses the existing transactional guard. It may edit only inspected,
existing production C# files within the active host permit; tests, controls,
shared solution files, unrelated paths, new files, arbitrary shell and agent-
executed checks remain forbidden. The host validates current GREEN, frozen
tests and the outside-scope workspace seal. An unchanged assessment avoids
redundant GREEN but does not bypass the final gate. After changes, stale
receipts are invalidated, GREEN is repeated and final verification refreshed.
A scoped verified regression may receive bounded repair; safe rollback restores
the checkpoint and requires fresh GREEN. Unsafe cancellation or scope drift
blocks acceptance rather than overwriting external edits. The final reviewer
still checks behavior and API compatibility. No new dependencies.
Native Windows and real DSH acceptance must still be run.


### Requirement coverage and scaffold failure recovery

Before writes or plan approval, a separate read-only Verification activation audits the original user request against explicit acceptance criteria. The host verifies verbatim requirement excerpts and exact task/criterion references, freezes the trace with the plan, and gives Planning one bounded correction. Natural-language completeness is a semantic review, not a deterministic claim. `requirementAudit` defaults to `true`; `false` exists only for legacy scripted qualification flows, and is not recommended for normal development.

Scaffold writes are journaled in memory within the existing lock and exact assigned scope. A failing controlled build permits only compiler-located assigned C# source repairs, never project-setting experiments. Duplicate compiler diagnostics trigger bounded read-only MSBuild Compile evaluation. Generated-source diagnostics are retained separately from writable repair paths. A failed scaffold restores only settled, unchanged agent-owned file mutations; later edits, ambiguous writes, or unconfirmed process cleanup are never overwritten. No recursive cleaning, Git reset, generated-artifact deletion, or durable crash recovery is implied. A conflict is reported for inspection. Existing generated artifacts may need separate verified cleanup.


### Planning contract

Planning declares independent `requirements` (`id`, verbatim `quote`, `description`, `kind`) and executable/semantic `criteria` with `covers` requirement IDs. Build/test/file/review checks remain compatible with the evidence engine. TDD behavioral requirements link to the test criterion; pre-freeze RED review requires a witness for each `req:<id>`. The independent plan reviewer compares the authored inventory and check links against the original request; the host checks only structural references and exact source excerpts. `requirementAudit: false` remains legacy scripted-fixture compatibility. Semantic completeness is not a theorem of schema validation. Formal errors are collected in one validator and rechecked before approval/execution. The streaming watchdog bounds incomplete tool calls separately from useful file writes. Existing nested-project restrictions remain conservative until proven safe by evaluated compile ownership; lexical source inspection after real compiler diagnostics is advisory, not a plan rejection rule.

Existing test projects named by an audited plan are qualified with supervised MSBuild evaluation before approval or write authorization, regardless of optional `discoveredFacts` pre-planning hints. Identity must hold for all target frameworks. The host reuses same-snapshot observations and carries verified facts across approval. New projects use declared scope and are independently checked after creation. Nested production/test directories remain disallowed until safe evaluated Compile ownership can be established. Planning metrics distinguish formal rejections, semantic rejections, submissions, self-checks and interrupted restarts.

### Author self-checks

Planning must obtain a successful `harness_validate_plan` receipt for the exact candidate before `structured_output`. One initial check plus ten corrections are allowed in the same activation; a changed or unvalidated candidate cannot complete. Exhaustion blocks rather than delegating malformed work. Existing no-progress, timeout and resource guards remain independent. Testing must run all assigned build/test checks after the last edit; RED checks must demonstrate the intended real failure identities and allowed causes, not compilation or infrastructure failure. Non-TDD checks must pass. Baseline compilation repair is not RED qualification. Receipts are activation-local, invalidated by writes and checked against current fingerprints. Independent Host RED/GREEN and review remain mandatory. Author checks remain mandatory even when the independent requirement audit is disabled.

A concurrent Planning validation is refused until the previous invocation settles. Testing check limits scale with the number of assigned build/test checks; the independent verification budget is unchanged. Test defects must be fixed by Testing; grounded production failures can be reported for Coding rather than certified as a passing non-TDD suite.

TRX diagnostic strings and method/display identities are decoded once from the non-expanding XML parser; CR/LF normalization precedes cause classification. No embedded exception text is accepted as a production throw site. The author plan check rejects nested duplicate requirement quotes and structural requirements linked only to test execution. Interrupted read-only Planning observations are reused only after disposal and snapshot comparison. Author test reruns use the existing exact-criterion/snapshot/policy reuse gate; independent RED still executes separately.

For TDD tasks with explicit behavioral requirements, Testing must return an author `coverage` self-review from the actual `authorCoverageInventory` attached to its test check. The same existing source-anchor and inventory validator checks it before pass; no extra agent or weakened independent review is introduced. This is a self-assessment and evidence-integrity gate, not mathematical proof of semantic coverage. Independent RED review remains mandatory.

Plan Review now returns per-requirement ID assessments without copying the author's links or quotes. The host checks the complete assessment inventory and preserves the exact frozen author plan. Legacy review payloads remain accepted by the old validation path. Oversized advisory narrative is rejected inside Planning's own self-check instead of being silently truncated. This does not replace the independent semantic assessment or prove the model's judgments correct.

### Compact Planning handoff

The live architect submits `tasks` with exact file scopes, `tdd`, and `checks`. Each check has kind, target, optional purpose and expectations (`quote`, `expected`, optional requirement kind). No author-generated IDs or covers arrays. Harness expands the compact proposal into its existing internal execution/coverage contract and validates it with the same path, ownership and MSBuild gates. Successful validation stores the exact normalized plan in the activation and returns a short planId. The child confirms only that ID; no full JSON regeneration. Each new validation invalidates the previous receipt; independent workspace/plan validation and user approval remain mandatory. Plan Review has exactly verdict/findings, with bounded and validated references; protocol defects stay with Verification, real architecture defects go to Planning. Successful discovery envelopes are unwrapped and retained under the original size bounds, prioritizing source reads. The earlier internal schemas remain for legacy direct lifecycle consumers, not for live DSH architect/review tools.

Qualification fixtures use the compact public schema and confirm the saved plan ID. The fixture-only adapter translates historical test cases; no full-plan compatibility path is exposed to live Planning.

Compact validation translates internal criterion/requirement diagnostics back to the original checks/expectations paths; a check targets exactly one repository-relative path. When a native result envelope cannot be decoded, only the exact small whole-file read already selected and successfully executed by Planning can be retained from its unchanged source; no extra repository discovery is performed. Planning metrics report review protocol rejects separately.

### Architect / Testing responsibility boundary

Live Planning now submits architecture-only delivery tasks: objective, production files, test directories, shared solution files, TDD, public contract/context and material requirements. No test framework, target, check, coverage mapping or test source selection is accepted from Planning. Independent review assesses architecture, then a read-only Testing preparation selects exact test paths, project/framework and build/test targets. Harness qualifies the complete selection and mints the existing execution/evidence contract before any write. Existing solution changes are listed separately and retain explicit user approval. Identical invalid plans do not consume distinct correction attempts; repeated no-progress is bounded. The previous compact adapter remains test-only/internal until obsolete fixtures are migrated.

Shared existing classic UTF-8 `.sln` files have a separate approved scope. Harness validates additive registration and seals the actual bytes after the settled result. Before frozen RED, the creating role can resolve an ambiguous registration with an exact additive edit. After RED, only Harness can add assigned projects using established solution mappings. Existing solution entries and configurations remain protected. Evaluated or observed frozen inputs cannot be registered through this exception. Frozen test inventories accept only exact other-task source bytes independently frozen by that task. Shared configuration changes require their normal explicit ownership and integrity checks.

The preparation stage qualifies existing test targets by real MSBuild identity even when semantic audit is disabled. It checks the approved architectural snapshot before and after execution-contract qualification. A separate build of the test project is optional (normal `dotnet test` builds it). Native DSH v4 settled read events are retained by call identity as a fallback; the host does not perform extra discovery. The optional pre-existing TDD refactor feature remains available for requested refactoring scope.

### Current stabilization defaults

`planApproval: auto` is the default: the Harness automatically accepts a validated, independently reviewed plan on an unchanged workspace, including its exact planned protected control-file scope. No UUID confirmation is required. Explicit `always` or `on-request` configurations retain manual behavior; material clarification and failed safety/evidence checks are not bypassed. `tddMode: auto` (default) selects TDD for authored production `.cs` changes; pure configuration/project/documentation changes do not force RED. For a deliberately non-TDD run set `tddMode: off`, or put `TDD: OFF` on the first line of the direct request. Planning's live schema no longer accepts a `tdd` choice. A saved plan is checked against the same host policy on resume. Non-TDD does not bypass ordinary build/test checks. Earlier historical sections describing model-selected TDD or mandatory approval for every protected file are superseded by this section.

### Single Testing activation

There is no separate preparation child. Harness derives production-only provisional builds for Scaffold, then Testing starts with the approved architecture and calls `harness_register_testing_scope` before its first edit or check. Registration validates exact paths, test project identity, cross-task ownership, sandbox and unchanged workspace, replaces the provisional evidence identity, establishes the trusted pre-edit baseline, and returns the execution contract to the same child. Normal Testing continues immediately to test authoring and self-check. Exceptional baseline compiler repair keeps the existing explicit recovery path. Prior provisional receipts never qualify the final execution contract. Shared solution seals and original change baselines are preserved across registration. Non-TDD Coding runs against production builds before Testing selects its scope.

### Failure diagnostics in the handoff panel

The observer now displays a terminal host diagnostic report and per-agent failure details, including bounded controlled-check results, validation errors, tool failures and recovery history. Red cubes link to their recorded diagnostics. Raw tool arguments and full model reasoning are not collected. Expected RED observations are not a final failure verdict. The view is read-only, local to the existing capability-protected observer, and in-memory; it is not a persistent log archive. Unclassified causes are explicitly reported as unknown.

### Compact RED diagnostics

The host checks full available runner rows, exact identities, and failure causes before accepting RED. The review prompt carries grouped messages, exception headers, assigned source locations and all failed case identities, but not repeated stack traces. The active independent RED reviewer can read one original runner diagnostic by its F id using `harness_read_red_diagnostic`; data is retained in memory for the current task's latest RED only. Full TRX retention remains available through `checkEvidenceDirectory`. Runner-truncated diagnostics remain invalid, and no acceptance or permission checks are relaxed. Separate test-method inventory and model context limits still apply.

### Resume an interrupted task

After a cleanly blocked run, restart or update the plugin and send `RESUME` in the same DSH session. Harness locates the last blocked native `harness_run` result and the original direct user request, traversing recognized resume turns. When available it reuses the original audited architecture (not a later summarized plan), revalidates its scope on the current workspace and obtains fresh RED/GREEN/review evidence. No historic test receipt or permission bypass is accepted. If the original history is absent or a later run completed, submit the original full request instead. Existing test sources are discovered as bounded hints; on explicit recovery an empty list can reuse files in the selected existing project, subject to normal ownership and project checks. NUnit is host-selected; incompatible existing project frameworks are rejected. Repeated scope rejections are bounded and recorded with actual submitted field presence and diagnostics.

### Existing test-project qualification and extension contracts

For a selected existing test project after approved architecture, evaluated package references can indicate a missing package-provided `IsTestProject`. The host attempts one supervised `dotnet restore` only when every evaluated framework identifies a supported test framework and Microsoft.NET.Test.Sdk; it re-evaluates MSBuild and still requires actual IsTestProject and framework identity. No name-based acceptance or project-file rewrite is allowed. The project-facts diagnostic records each target framework and restore attempt. Extension-aware test-quality checks identify closed operation symbol sets, fixed counts and explicitly planned future-symbol negatives in common C# assertion idioms. Testing preserves test identities and negative coverage, and independent reviewers verify the actual extension contract. Final review may be scheduled from the just accepted single-task snapshot; the final fresh before/after evidence gate remains mandatory.

### Pre-RED coordination for extensions

Scaffold creates every missing approved C# source/project, including additions to existing projects; tracked deletions remain protected. Testing receives independently identified conflicting legacy test sources in its qualified scope. A single pre-RED scope expansion is permitted only for confirmed conflicting existing sources already present in the evaluated test project; it preserves the previous production/test baseline and executable criteria. Missing-type recovery requires compiler CS0246, exact assigned test location, unique missing planned production filename and architecture mention; Testing hands off to a scoped Scaffold transaction, then the host builds and checks the API before retrying Testing. No production writes by Testing, post-RED expansion or arbitrary API invention. Repeated forbidden production writes stop the activation. Recovery may refresh a baseline after changing only identified legacy conflict files, provided all original test identities and failure evidence survive. Full native validation is required.

### Automatic Testing scope and resumed test authoring

For a task with one existing candidate test project and exact existing test filenames matching approved production filenames (all changed source names for new tasks, reusable matching files for resumed tasks), the host proposes scope, includes confirmed extension conflicts, and verifies evaluated NUnit identity and production project references before granting writes. Ambiguous cases retain normal Testing registration. The RED author receives test-only instructions, not an implementation assignment. Repeated forbidden production writes may trigger one bounded activation restart if cleanup and production seals remain valid. Resumed RED authoring may refresh changed assigned test sources only after a fresh execution, with every original case identity preserved, no previously passing case regressing, and unchanged production/outside-test evidence; independent coverage review receives original changed sources. No old test receipt authorizes acceptance.

### Review of changed legacy expectations

A resumed author may create a provisional Passed-to-Failed transition only when the exact executed identity is preserved and its uniquely identifiable assigned test method actually changed. The host retains original source and case evidence, reruns the suite, and requires independent source-grounded RED coverage review of those transitions before Coding. Missing identities, skipped cases, unchanged-method regressions and changed external inputs remain rejected. A reviewed coverage correction can return a failing legacy case to passing without removing its identity. Automatic scope registration hides its registration tool; ambiguous/manual scope selection remains available. Registered RED prompts omit redundant project facts and raw baseline failure rows. The host retains the full evidence for acceptance. A new RESUME after a process restart establishes a fresh baseline; earlier rejected runs did not persist full original test-source snapshots, so historical transitions that occurred before this version cannot be reconstructed automatically. The independent coverage review must still assess legacy versus new behavior in actual sources. Mandatory independent fingerprint seals are unchanged; only redundant repeated input digest computations were removed.
