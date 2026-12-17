# Harness — DSH and OpenCode

A shared, in-place engineering lifecycle for .NET development, with separate DSH and OpenCode adapters. Knowledge is an independent read-only MCP integration, not an alternate writer. No Git worktrees.

## Lifecycle

Planning → independent architecture review → Scaffold (when required) → Testing (scope registration, authoring, build and genuine RED) → Coding (minimal implementation and GREEN self-check) → independent GREEN verification → Reviewing → optional scoped Refactoring on a concrete review suggestion → final evidence gate.

Planning proposes exact production paths, test roots, shared solution registration, architecture and verbatim requirements. It does not choose test commands, test files, framework, TDD or refactoring. Harness selects TDD and validates the plan; the agent confirms only the saved planId. Automatic approval is the default. Clarification is still possible when material requirements are missing.

Testing selects actual project/files and controlled checks, reusing verified existing projects when permitted. Scope registration and authoring occur within one activation (or automatic scope registration where justified). Testing builds and runs its tests, repairs authoring defects and obtains RED caused by missing implementation or genuine assertions. Host independently checks evidence and freezes the test inventory. Coding implements only the assigned behavior; it cannot edit frozen tests. Independent verification and review cannot substitute a model verdict for execution evidence. Refactoring is triggered only by a concrete, scoped suggestion in an otherwise passing final Reviewing result; it is bounded and revalidated. Ordinary GREEN does not require an additional Refactoring activation. All final checks must bind the accepted source version.

No test weakening, invented receipts, unapproved control changes or cross-workspace writes. Recovery is bounded and uses actual observed failure evidence; unavailable isolation or evidence fails closed.

## Layout

- `src/core/{orchestration,planning,testing,recovery,workspace,evidence,ui}`: common lifecycle, policies and state.
- `src/dotnet/`: controlled .NET builds, test execution, compiler/discovery, Windows process supervision.
- `src/contracts/`: runtime and tool contracts.
- `src/adapters/{dsh,opencode}`: platform-specific tools and UI. Public DSH entry points in `src/` are kept for existing overlays.
- `tests/`: unit, integration, contracts, native, OpenCode, qualification, fixtures.
- `tests/runner/`: test inventory, runners, coverage and mutation checks; `tests/qualification/`: qualification drivers; `tests/benchmarks/`: performance measurements.
- `tools/runtime/`: native .NET helpers used by the runtime; `tools/release/`: build, packaging and dependency maintenance; `tools/diagnostics/`: offline diagnostic analysis. Only runtime helpers are shipped with the plugin; `vendor/`: pinned offline archives.

## Install and use

- [DSH on Windows](docs/INSTALL-WINDOWS.md), using the public `src/engineering.ts` entry and [example overlay](overlay.example.yml).
- [OpenCode](docs/INSTALL-OPENCODE.md), including Desktop/TUI. The current OpenCode adapter requires explicit trusted-local execution; it does not supply DSH AppContainer isolation.
- [Settings](docs/SETTINGS.md).

Use supported Node ^24.22.3 or >=26.13.1 and .NET 10 SDK for native qualification. Install development dependencies with `npm ci --offline --no-audit --no-fund`. Use a disposable ordinary checkout before running a real model. Do not treat a mock or skipped native check as production acceptance.

## Development commands

```powershell
npm ci --offline --no-audit --no-fund
npm run test:inventory
npm test
npm run test:universal
npm run test:universal:boundaries
npm run test:universal:parity
npm run test:mutation:safety
npm run test:native
npm run test:library
npm run test:desktop
```

The test inventory is centralized in `tests/runner/test-suites.json`. `test:universal` covers shared contracts and OpenCode runtime; the Desktop suite is separate (`test:desktop`). CI executes each once, and runs the complete native suite with `DSH_DOTNET_ACCEPTANCE=1` in the SDK job instead of repeating its non-SDK scenarios in the contracts job. Missing or stale test paths fail the inventory check. Native SDK/provider/ACL suites require their own documented environment and must be reported separately; see [qualification](tests/qualification/README.md). For all supported commands use `npm run`.

Build outside the checkout after committing changes:

```powershell
npm run release -- C:\Temp\HarnessRelease
npm run release:core -- C:\Temp\HarnessRelease
npm run release:opencode -- C:\Temp\HarnessRelease
```

The source archive is a development distribution. Installed packages do not need old handoffs, historical qualification reports or test evidence. See [dependency inventory](docs/DEPENDENCIES.csv) and vendor notices.

## Qualification status

[Current qualification checklist](tests/qualification/README.md). A passing CI suite proves only the tests actually executed at its reported revision. The Python Knowledge/Harness P4 installation workflow is manual-only and separate from this Harness's automatic CI. Real DSH/OpenCode model behavior and unqualified production repair publication remain separate release gates.
