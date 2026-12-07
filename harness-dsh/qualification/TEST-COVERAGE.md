# Safety-oriented coverage expansion

Base commit: 8e5cd0f6a6ed695fe6a740148e4c85e8cbdf0b8a. This branch changes tests, test commands, and qualification tooling, not production behavior.

## New regression suites

| Suite | Node test cases | Focus |
| --- | ---: | --- |
| safety-verifiers.test.ts | 84 | Full RED/GREEN/regression truth tables (80 cases), exact selectors, recovery, size limits and identity collisions |
| safety-progress.test.ts | 7 | Stream splitting, watchdog limits, token metrics, literal convention facts, ownership loss during fingerprint recovery |
| safety-contract.test.ts | 23 | Immutable plans and semantic verdicts, runner failure precedence, TRX counter/definition/XML rejection, multi-framework provenance and receipt reuse |
| safety-filesystem.test.ts | 7 | Real Git worktrees and lock ownership, retained evidence, directory aliases, sandbox vetoes, malformed completion markers and fixed MSBuild arguments |
| Total | 121 | Includes parameterized cases; assertions within one test are not counted as separate tests |

All four suites are included in the explicit npm test inventory, which is also consumed by the existing qualification runner. The existing native and acceptance suites remain mandatory for their respective qualification scopes.

## Measured coverage and execution

Local environment: Linux, Node 22.16.0 (not the supported production Node version). Actual repository files were reconstructed from their Git contents and verified against the Git blob SHA before execution. GitHub could not be cloned from the execution container. No DSH SDK, installed Desktop, .NET SDK, fast-xml-parser or c8 was available there.

The following figures are **Node V8 coverage of the specific modules**, not whole-project or c8/Istanbul coverage. Before/after comparisons use the existing agent-cycle and fingerprint-recovery tests plus the new safety-progress tests, on unchanged production sources.

| Module | Lines before | Lines after | Branches before | Branches after | Functions after |
| --- | ---: | ---: | ---: | ---: | ---: |
| agent-progress.ts | 44.30% | 100% | 88.89% | 100% | 100% |
| fingerprint-recovery.ts | 100% | 100% | 95.45% | 100% | 100% |
| reprolab/red-verifier.ts | not measured | 100% | not measured | 100% | 100% |
| reprolab/green-verifier.ts | not measured | 100% | not measured | 100% | 100% |
| reprolab/regression-verifier.ts | not measured | 100% | not measured | 100% | 100% |

Combined critical Node coverage gate: 97/97 tests (6 pre-existing, 91 new); 100% lines, 100% branches, 100% functions, no skips. The isolated filesystem suite also passed 7/7 tests on real Linux filesystems and Git worktrees. Its Windows shell/Job and sandbox interfaces are doubles, not real native execution. Filesystem suite-only coverage (not full suite): check-evidence 87.72% lines / 74.19% branches; sandbox-preflight 85.56% / 76.00%; windows-job 76.07% / 68.42%; workspace-lock 89.66% / 77.78%.

Thus 98 new test cases were executed as actual Node tests (104 with the six old tests). Separately 22 of the 23 safety-contract cases passed an isolated JavaScript evaluation of the corresponding unchanged source functions with a small assertion adapter. This is supplementary evidence, not an actual Node module test run or a coverage measurement. The actual fast-xml-parser XML test was not executed, and the complete safety-contract suite must be run with installed dependencies. The global c8 baseline and after-change coverage remain unmeasured.

## Targeted mutation verification

The checked-in mutation script copies only the relevant modules/tests into a temporary directory, runs an unmodified baseline, then applies 13 deliberately unsafe one-line changes one at a time. It checks that each mutant is rejected with the same test inventory, nonzero failed tests and no skip/cancellation. The real source checkout is not modified. Windows execution reuses the existing qualification process runner.

Local result: **13/13 mutants killed**, 0 survived, 97 passing tests in the unmodified baseline. The mutations test acceptance of absent RED failure fingerprint, frozen fixes, changed GREEN test patch/command, incomparable regression, new failures, overlapping and non-exact selectors, incorrect parameterized count, fingerprint ownership loss, reasoning budget bypass, delayed failure watchdog and erroneous token accounting.

This is a focused mutation sample, not exhaustive mutation coverage.

## Running

From harness-dsh, after installing the existing offline dependencies with the supported Node version:

```powershell
npm test
npm run test:coverage
npm run test:coverage:critical
npm run test:coverage:critical:per-file
npm run test:mutation:safety
npm run test:coverage:library
npm run test:coverage:native
npm run test:coverage:acceptance
npm run test:qualification -- --testkit-only
```

The general c8 reports are separate (coverage/unit, coverage/library, coverage/native, coverage/acceptance); do not average their percentages. To establish a project-wide delta, use the same supported Node, SDK, dependencies and test selection on the base commit and this branch; report per-file and branch-level gaps. The critical Node gate measures the five explicitly imported critical files, requiring 100% lines/functions and 100% branches in aggregate. The additional c8 gate targets the same five modules and enforces per-file thresholds (100% lines/functions, 95% branches/statements); its exact c8 results must still be validated on the supported environment.

## Open gates

- Full npm test and c8 coverage, including real XML parsing and actual library tests.
- Native DSH SDK integration and Windows Desktop qualification.
- Real Windows Job Object process-tree cleanup under restricted token and nested jobs.
- MSTest, NUnit and xUnit adapters with actual multi-target and multi-assembly fixtures.
- End-to-end Calculator, multiple-class tasks, real local-model runs, E1-E10 and measured performance on the 38,000-file repository.

100% line or branch coverage cannot prove absence of errors. Do not waive these gates or declare production-ready based on the isolated suite.


## Additional real-filesystem coverage: storage and lock boundaries

The eight cases in `tests/unit/safety-storage.test.ts` supplement the previous 121 new cases (129 added cases in total relative to the base commit). They run actual Git and local filesystem operations, without replacing the production filesystem or process interfaces.

- Six independent concurrent processes: exactly one lock acquisition, five explicit denials, abandoned lock remains held.
- Ancient lock timestamps, malformed owner JSON, and a released handle attempting to release a successor's lock.
- Scratch-directory fallback with a junction/symlink and a non-directory candidate; all-unsafe and non-Git fixtures refuse to create scratch output.
- Canonical diagnostic directory containment, including an alias into the workspace and a similarly named sibling directory.
- Exact UTF-8 byte budget, 100-TRX boundary, explicit omissions, oversized RED contract rejection and contract count limit.

Verified using actual Node 22.16.0 on Linux. All three source files and three original test files were checked against their Git blob SHA; the new test file's Git blob SHA is `6224bd1e515e49b5431a3b391e799d4633e21669`, identical to the executed local file.

A/B comparison: the baseline is only the three original storage suites from main (7 cases); the after-run adds the eight new storage cases (15 cases). Both runs passed with zero failures, cancellations or skips. This controlled comparison does not include the separate safety-filesystem suite already added earlier.

| Module | Lines before / after | Branches before | Branches after | Functions after |
| --- | ---: | ---: | ---: | ---: |
| check-evidence.ts | 100% / 100% | 85.11% | 93.10% | 100% |
| workspace-check-temp.ts | 94% / 94% | 80.65% | 90.63% | 100% |
| workspace-lock.ts | 100% / 100% | 70.00% | 81.82% | 100% |
| Combined | 97.79% / 97.79% | 81.82% | 91.09% | 100% |

Reproduce from harness-dsh:

```powershell
node --experimental-strip-types --experimental-test-coverage --test-coverage-include="src/core/workspace/workspace-lock.ts" --test-coverage-include="src/core/evidence/check-evidence.ts" --test-coverage-include="src/dotnet/process/workspace-check-temp.ts" --test tests/unit/workspace-lock.test.ts tests/unit/workspace-check-temp.test.ts tests/unit/check-evidence.test.ts tests/unit/safety-storage.test.ts
```

All eight new cases are registered in the normal test and unit coverage commands. Production sources remain unchanged. These results cover real Linux filesystem and process behavior, not Windows NTFS or the DSH sandbox. Uncovered error branches still exist, including filesystem errors during lock creation and exceptional Git scratch paths; the complete project-wide coverage and native qualification remain open.


## Inventory optimization follow-up

The initial coverage phase above left production sources unchanged. The subsequent
optimization phase changes two production algorithms, keeping the previous test
oracles and all acceptance rules. No new package, LLM invocation, cached workspace
snapshot, skipped verification step, or persistent index is introduced.

- RED selector resolution retains linear matching for small contracts (fewer than
  eight selectors or fewer than 256 rows). Larger runs index only the requested
  names in one pass. Exact method/display unions, row order, missing rows,
  parameterized counts, overlapping selectors and ambiguity diagnostics are preserved.
- Test path classification compiles the project directories and root-project names
  once for each fresh Git inventory. Both the targeted and full inventory paths use
  the same matcher. No Git scan, content hash, pre/post seal or ignored-input check
  is removed. The public isTestPath predicate remains available.

Six additional regression tests bring the number of new cases relative to the original
main baseline to 135. They compare the optimized algorithms to the original linear
implementations, including 120 deterministic mixed selector fixtures, threshold
boundaries, ambiguous aliases, missing entries, parameterized row counts, project
directory boundaries, root projects, Unicode names and a 38,000-path fixture.
The executed files were checked against their committed Git blob hashes.

Actual local run (Linux x64, Node 22.16.0): the 84 existing verifier cases and six
new cases passed (90/90, no skips). Node V8 coverage was 100% lines, branches and
functions for all three reprolab verifier modules and the new test-inventory.ts.
Four additional deliberate mutations were independently killed by the new suite:
double counting a row matching both name and method, losing a method alias,
using display name for a method-only selector, and accepting an invalid directory
prefix. All six tests ran for each mutant. The combined 17-mutant command is
registered but was not re-executed in its entirety during this follow-up.

### Measured in-memory performance

Command: `npm run benchmark:inventories`. Seven paired iterations with alternating
execution order, fixture setup excluded; median milliseconds. Each benchmark first
asserts exact equality against the pre-optimization algorithm. Linux x64, Node
22.16.0, AMD EPYC 9V74. These are synthetic inputs, not an actual IPM repository
or an end-to-end DSH run.

| Operation (38,000 rows/paths) | Before ms | After ms | Speedup |
| --- | ---: | ---: | ---: |
| RED, 1 selector | 1.247 | 1.285 | 0.97x |
| RED, 8 selectors | 0.923 | 0.640 | 1.44x |
| RED, 64 selectors | 7.693 | 1.407 | 5.47x |
| RED, 256 selectors | 33.053 | 2.111 | 15.65x |
| Test path classification, 1 project | 13.078 | 10.295 | 1.27x |
| Test path classification, 16 projects | 91.689 | 9.965 | 9.20x |
| Test path classification, 128 projects | 621.214 | 11.122 | 55.86x |

The small singleton measurement is effectively unchanged with a slight measured
slowdown; no universal speedup is claimed. The larger path-classification
measurements use deliberately nonconventional project directory names, for which
the old predicate scanned the project list repeatedly. The benchmark excludes
Git, filesystem reads, SHA-256, .NET SDK, LLM and DSH startup. The existing
fingerprint benchmark and real Windows/IPM measurements remain necessary.
Full npm test, integrated dotnet inventory tests, native DSH/Windows, c8 gates
and full qualification have not been executed in this follow-up environment.

Commands:
```powershell
npm test
npm run test:coverage:critical
npm run test:mutation:safety
npm run benchmark:inventories
npm run benchmark:qualification
```


## Conditional refactoring follow-up

Reused the existing optional TDD refactor mode rather than introducing an agent,
state machine, or package. Triggered after trusted GREEN by an explicit plan
flag, at least two eligible production C# sources, or the third implementation
attempt. A single ordinary source without a plan flag or two repairs does not
activate the stage. Only one refactor activation per task, including no recovery
retry of a stopped activation. No test/build tools are exposed to that activation.

The host seals the current GREEN, exact allowed existing C# source paths,
frozen test inputs (including evaluated linked sources), friend grants and the
workspace outside the allowed paths. On a real edit it discards prior check
receipts and task acceptance evidence, requires a fresh GREEN, then refreshes
build and semantic criteria before final independent Reviewing. A no-op skips a
duplicate GREEN but still requires the live final gate. A failure blocks
completion instead of performing an unsafe automatic rollback.

Added five lifecycle scenarios and 15 filesystem/guard subcases; expanded the
scripted native Calculator qualification to require actual raw GREEN evidence
both before and after the edit. The repository test files are included in the
existing npm test and qualification inventories.

Validation in this session: 50/50 lifecycle scenarios and 15/15 refactor guard
subcases passed in isolated JavaScript execution of fetched production logic
with mock libraries, filesystem/fingerprint doubles, and assertion/clone
compatibility shims. The checked-in guard subcases use actual Git/filesystem
operations when run normally. That complete Node test-file run, actual .NET SDK,
native DSH, Windows permissions and Job Objects were not executed here. No
project-wide coverage percentage or end-to-end speed improvement is inferred.
Automatic triggers are heuristics, not Roslyn findings; public API/semantic
equivalence remains the responsibility of frozen tests and independent review.

Run:
```powershell
npm test
npm run test:qualification -- --testkit-only
```
