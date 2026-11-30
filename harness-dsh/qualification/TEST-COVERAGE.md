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
| agent-progress.ts | 44.30% | 100% | 88.89% | 98.77% | 100% |
| fingerprint-recovery.ts | 100% | 100% | 95.45% | 100% | 100% |
| reprolab/red-verifier.ts | not measured | 100% | not measured | 100% | 100% |
| reprolab/green-verifier.ts | not measured | 100% | not measured | 100% | 100% |
| reprolab/regression-verifier.ts | not measured | 100% | not measured | 100% | 100% |

Combined critical Node coverage gate: 97/97 tests (6 pre-existing, 91 new); 100% lines, 99.48% branches, 100% functions, no skips. The isolated filesystem suite also passed 7/7 tests on real Linux filesystems and Git worktrees. Its Windows shell/Job and sandbox interfaces are doubles, not real native execution. Filesystem suite-only coverage (not full suite): check-evidence 87.72% lines / 74.19% branches; sandbox-preflight 85.56% / 76.00%; windows-job 76.07% / 68.42%; workspace-lock 89.66% / 77.78%.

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

The general c8 reports are separate (coverage/unit, coverage/library, coverage/native, coverage/acceptance); do not average their percentages. To establish a project-wide delta, use the same supported Node, SDK, dependencies and test selection on the base commit and this branch; report per-file and branch-level gaps. The critical Node gate measures the five explicitly imported critical files, requiring 100% lines/functions and at least 95% branches in aggregate. The additional c8 gate targets the same five modules and enforces per-file thresholds (100% lines/functions, 95% branches/statements); its exact c8 results must still be validated on the supported environment.

## Open gates

- Full npm test and c8 coverage, including real XML parsing and actual library tests.
- Native DSH SDK integration and Windows Desktop qualification.
- Real Windows Job Object process-tree cleanup under restricted token and nested jobs.
- MSTest, NUnit and xUnit adapters with actual multi-target and multi-assembly fixtures.
- End-to-end Calculator, multiple-class tasks, real local-model runs, E1-E10 and measured performance on the 38,000-file repository.

100% line or branch coverage cannot prove absence of errors. Do not waive these gates or declare production-ready based on the isolated suite.
