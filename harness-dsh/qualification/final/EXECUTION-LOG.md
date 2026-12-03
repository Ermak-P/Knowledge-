# Execution log

Times are Europe/Moscow on 2026-12-03. The evidence packet contains
the per-run timing, exit codes and exact current source identity.

| Time | Revision | Operation and result |
| --- | --- | --- |
| Before 08:15 | `36c16947` | Verified the branch, baseline, untracked Rider files, historical review, toolchain and Windows evidence. Started native NUnit fixture replay. |
| 08:15–08:25 | `e1d48692`, `f37ff83c`, `272b8aef` | Added direct publication tests, mandatory requirement negatives, candidate-bound phase history and scoped DSH proposal validation. The pre-change regression tests exposed both the missing negative and the missing durable phase API. Focused reruns passed. |
| By 08:25 | `272b8aef` | Host suite 374/374 on Node 24.23.0. Publication test coverage 100% lines/functions and 70.21% branches. IPM read-only inventory had 81 paths. All six fingerprint samples rejected an ignored NuGet build input, with median rejection 335 ms. |
| By 08:26 | `811f5cad`, `2596aefe` | Added contract-defect diagnosis and observed compiler/checkpoint context. Both PowerShell driver unit runs passed after clearing the inherited nested Node test context. PowerShell 7 required explicit environment-provider removal. Added skip and publication coverage gates. |
| By 08:26 | Fixture run before durable phases | Native NUnit, 7/7 and no skips. Six requirement-specific mutants rejected. Native single-file fixture publication and fresh GREEN passed. |
| After 08:26 | `70eaec3c` | Clarified the Testing proposal prompt after the local model conflated returning replacement text with modifying a frozen file. The deterministic native provider passed. The packet records the final local-model attempt. |

The historical 38,000-file A/B measured 7.63× clean and 7.80× dirty
directory speedups. This session's synthetic run used auto/native under
concurrent test load, with medians 6.46 s clean and 7.46 s dirty. It is
a separate workload and provides no comparable directory speedup result.
