# Analyzer qualification

The executable analyzer matrix is development-only. It is not a runtime dependency or a current acceptance contract. See the [testing policy](../../../docs/TESTING-QUALITY.md) and [qualification checklist](../README.md) for current requirements.

## Execute without npm installation

Requires a .NET 10 SDK, Node, and locally available candidate NuGet packages.
The profiles in `cases.json` are exact candidate versions, not a product
dependency decision. Use an explicitly reviewed alternative manifest when
the target environment has different versions. Do not silently substitute
versions or mark unavailable packages as a coverage gap.

From harness-dsh (PowerShell):

    node --test tests/qualification/tdd01-qualification.test.mjs
    node tests/qualification/qualify-tdd01.mjs --out (Join-Path $env:TEMP ("dsh-tdd01-" + [guid]::NewGuid().ToString("N")))

The script uses the existing NuGet package cache and a local empty feed by
default. To include a real local NuGet feed, append `--feed C:\LocalNuGet`
(repeat for multiple local feeds). To use a specific prepopulated global
package cache, append `--packages C:\LocalNuGetCache`. Both must be existing
local directories. No automatic download or npm installation. Restore uses
an explicit NuGet.Config and local source arguments. This is source
configuration, not proof of OS-level network isolation. Run on the offline
target to qualify offline availability. Use a new evidence directory for
each run; the script refuses to overwrite an existing directory.

The 25 pairs are independent compile/analyzer experiments, not runtime
proofs of business correctness. Each case compiles both defective and
corrected assertion/API variants (or intentionally invalid compiler
examples). A correct assertion can fail when deliberately fed incorrect
production data. Preserve that distinction. Review source snippets and
diagnostics together. A candidate profile may need adaptation for a
particular .NET SDK; no compatibility claims are made before execution.

Outputs: matrix.json, matrix.tsv, exact fixture source/projects, per-build
and restore logs, SARIF, binary logs, resolved assets, package license and
nuspec evidence where present, and sha256.json. Scratch projects remain in
a unique temporary directory for investigation. Inspect artifact contents
before sharing: build logs can contain local paths and environment details.
The runner is standalone qualification tooling, not a production sandbox
or a substitute for Harness process supervision. Do not run untrusted
manifests or packages.

## Matrix interpretation

- rule-detected: nominated diagnostic observed on defective fixture only.
- candidate-review: differing diagnostic exists, but mapping is not proven.
- gap: nominated rule absent or not selective, or no distinguishing
  diagnostic under the tested configuration. Not a proof that every
  available analyzer or disabled rule lacks coverage.
- control-observed: valid exact-membership comparison control; inspect
  any warning to assess false positives.
- unverified: missing/incompatible tool, package, build, evidence or
  profile canary. Must not be interpreted as absence of support.

A successful experiment is still `measured-needs-independent-review`.
A reviewer must classify partial coverage and false positives, verify
licenses and dependency compatibility, and decide whether a gap merits
a blocking rule, advisory diagnostic, or independent requirement review.
A failed profile canary invalidates its other observations. This
experiment is not itself the production semantic gate.
