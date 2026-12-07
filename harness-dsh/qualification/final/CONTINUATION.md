# Systematic TDD continuation

The implementation snapshot is `70eaec3c2886caf06d2d151d0ff5bac42dd665cf`
on `codex/dsh-systematic-tdd`, based on `36c16947`. This handoff is
committed after the implementation snapshot. The local evidence packet's
`current-state.json` records the exact exported HEAD and archive result.
Run `git rev-parse HEAD` before resuming. The only untracked workspace
content observed at handoff was `fixtures/dotnet/.idea/`. It is user-owned.

| Area | Status at handoff | Evidence |
| --- | --- | --- |
| Functional implementation | BLOCKED | Host regressions and the authored native NUnit repair matrix passed, security-unqualified. The production lifecycle stops with a saved test proposal. |
| Real DSH/model-driven qualification | BLOCKED | The native child and schema work with a deterministic provider. The local model smoke and complete model-driven lifecycle are tracked separately. |
| Windows security qualification | BLOCKED | Prior AppContainer canaries passed. Effective private staging, restricting-SID checks and grant-time safety lack release evidence. |
| Packaging and offline qualification | NOT QUALIFIED | Supported Node and both PowerShell driver regressions passed. The evidence packet records full archive driver exit codes and mandatory suite counts separately. |

## Entry points

- `src/core/orchestration/lifecycle.ts` owns the live Planning, Scaffold, RED, freeze,
  Coding, independent GREEN diagnosis, verification and review flow.
  The `test-defect` route calls the host proposal adapter. Contract,
  infrastructure and ambiguous failures block automatic repair.
- `src/engineering.ts` starts native DSH children with
  `ctx.subagents.startActivation`. The installed spawn provider accepts
  `agentPreset`. The installed activation spec has no public
  `toolFilter` field. The host uses the child scope tool restriction and
  independently guards execution. The frozen proposal child has only
  `structured_output`.
- `src/core/testing/repair-proposal.ts` validates the test path, requirement and
  failure identities, fingerprints, checkpoint bytes and producer
  independence. It persists whole-file UTF-8 content and its Host
  SHA-256 with predicted RED and GREEN behavior.
- `src/core/testing/controlled-test-repair.ts` runs the existing staged repair protocol
  for a qualified adapter. It is used by the native qualification fixture.
  `src/core/testing/tdd-checkpoint-store.ts` stores qualified or observed checkpoints,
  proof reservations and candidate-bound phase evidence.
- `src/core/testing/test-publication.ts` owns the existing single-file publication
  protocol. `src/core/testing/publication-recovery.ts` inspects the durable intent,
  original, replacement, backup and receipt. Unfinished repairs are
  visible across run IDs and require settlement before a new run.

## Resume implementation

1. Obtain an isolated Windows VM or equivalent with a private SDK, NuGet
   feed and fixture source import. The current host account received a
   Hyper-V authorization error. Keep production replay and trusted
   cross-run acceptance disabled.
2. Move stage, execution and disposal operations from the authored
   fixture adapter to a production adapter for the restricted SDK-style
   C# profile. Reuse `runCheck`, compiler provenance, the existing
   checkpoint store and the native Job Object supervisor. Require genuine
   external dependency and workspace identity evidence before materializing
   an executable checkpoint.
3. Route Coding and initial Testing through Host-validated structured
   candidates applied to that disposable workspace. Legacy paths still
   accept scoped native write/edit tools. Bind actual independent
   diagnosis, frozen hashes and test contract to Host-issued DefectProof.
   Pass the validated Testing output through the existing repair runner.
4. Register a small set of Host-controlled negative controls for supported
   requirements. Use the exact same candidate for semantic validation,
   re-RED, negative control and GREEN. Add independent DSH Verification
   after all three execution receipts. Unsupported requirements block.
5. Qualify the existing single-file publisher with cooperating and
   external writes inside the allowed environment. Wire receipt
   invalidation, fresh GREEN and independent Verification back into the
   live lifecycle. Run scenarios A through F, including both defects and
   a restart through every specified interruption point. Record actual
   execution receipts and the independent review result.

## Reproduce

```powershell
git status --short --branch
git rev-parse HEAD
Set-Location harness-dsh
npm test
npm run test:coverage:publication
node --test tests/native/frozen-proposal-native.test.ts
```

Use Node 24.23.0 and .NET SDK 10.0.404 for the observed Windows setup.
For a read-only real model smoke with the local Ollama route, set
`DSH_LOCAL_PROPOSAL_MODEL=qwen3.5:2b` in the test process and rerun
`tests/native/frozen-proposal-native.test.ts`. It submits authored synthetic
source to the local API. It does not compile or publish model output.
Set `DSH_SYSTEMATIC_FRAMEWORK=nunit` and `DSH_SYSTEMATIC_PUBLISH=1` only
for the checked-in authored fixtures when rerunning
`npm run test:systematic-native`. See [Workstream A](WORKSTREAM-A-STATUS.md),
[Workstream B](WORKSTREAM-B-STATUS.md), and [execution log](EXECUTION-LOG.md).
