# Systematic TDD implementation checkpoint

Status: partial implementation, not final acceptance. The architecture approval
does not establish native compatibility. TDD-01 remains partially measured
(see WINDOWS-2026-12-01.md). No new custom Roslyn rules or package dependencies.

## Changes

- TDD-02: experimental pre-RED build using the existing trusted .NET runner
  and project-configured compiler/analyzers. Enable explicitly with
  `experimentalSemanticCompilation: true`. Unavailable/incomplete output,
  analyzer-load failure, compilation failure and stale inputs prevent RED.
  This is NOT a complete SemanticModel/IOperation adapter, does not prove
  individual analyzers ran, and may add a build. Default remains disabled
  pending Windows qualification and completion of TDD-01.
- TDD-03: existing read-only Verification receives actual TRX messages and
  bounded stack traces, checks expected values, assertion semantics and
  reachability of GREEN; observed existing assigned production and test
  files and the original RED workspace fingerprint are required. No extra
  role in the successful path.
- TDD-04: actual trusted scoped production compile failures remain routed to
  Coding; ambiguous GREEN failures get independent read-only Verification.
  Diagnosis binds criteria, all failed identities, observed test and
  production paths, and the live fingerprint. Non-production/uncertain
  findings stop rather than silently editing frozen tests. A test defect
  is blocked until the native repair adapter is qualified.
- TDD-05: host-side content-addressed checkpoint store, missing-file records,
  bounded copy and isolated empty staging materialization. Caller must
  supply a qualified complete MSBuild closure and verified external
  inputs. It does not discover transitive inputs, build isolated worktrees
  or authorize replay itself. File permissions and arbitrary external
  dependencies are not yet reproduced. Not connected to production.
- TDD-06: proof mint/validation policy, persisted proof and single-use
  reservation, maximum two cycles, repeated-defect detection, blocked
  interrupted journal, orchestration for staged semantic analysis,
  repeated RED, independent review, GREEN and publication. No native
  publication adapter, no live test writes, no automatic rollback.
  Adapter must provide actual independent evidence, process isolation,
  atomic compare-and-swap publication and dependent receipt invalidation.
  Store assumes existing cooperative workspace lock; native disk/crash
  durability and cross-process Windows behavior still need qualification.
- TDD-07: bounded semantic receipt cache policy covering all nine
  compilation provenance components. No cache used in production until
  actual evaluated input collection exists.
- TDD-08/09: optional mutation eligibility and requirement-bound property
  planning policies; no live Stryker/FsCheck invocation. No packages
  installed or promoted to required. Independent review is not a
  mathematical proof of non-tautology.
- TDD-10: tests/systematic-tdd-policy.test.ts,
  tests/tdd-checkpoint-store.test.ts and lifecycle regressions. Full
  multi-task .NET benchmarks and native Windows acceptance remain open.

## Validation

`npm run test:systematic-tdd` (or run the underlying Node command without npm
installation). Existing native DSH and acceptance suites remain required.

Executed isolated JavaScript policy/lifecycle cases using repository source
with imports stripped and injected test doubles: 9 policy tests (92
assertions), 56 lifecycle scenarios. These are not native Node test runner
results, real filesystem execution, real DSH, Roslyn or Windows tests.
Added but not executed: four native filesystem tests. Browser module and
new host policy/store modules parsed. Git checkout unavailable in the
execution container (DNS failure), SDK absent. No claim of speedup.

## Remaining acceptance blockers

1. Complete the analyzer qualification and reuse comparison with the exact
   installed DSH/Roslyn versions; decide blocking analyzer rules.
2. Qualify the experimental compiler build; implement evaluated semantic
   provenance and use existing compiler results without redundant work.
3. Native complete dependency closure and isolated replay adapter
   (including dirty/new/deleted inputs, imports, references, toolchain
   and package identity). Qualify existing dsh-reprolab first.
4. Native restricted Testing activation in staging and transactional
   publication; recovery, cancellation and dependent evidence invalidation.
5. Integrate cache with actual input provenance, optional mutation/property
   tools where available, and compare complete tasks across project types.
6. Full regression, Windows/offline acceptance and independent DeepSeek
   implementation review.

No modifications to main or the user's local IPM workspace.
