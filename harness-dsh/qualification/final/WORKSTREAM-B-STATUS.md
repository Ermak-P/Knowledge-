# Workstream B · Windows security

**BLOCKED.**

The existing AppContainer architecture uses a new profile SID, a
restricted process under the native Job Object supervisor, and private
copies of the authored workload and toolchain. Historical Windows
evidence records zero AppContainer capabilities, denied external writes,
registry and inherited-handle canaries, offline .NET restore and VSTest,
descendant job membership, cancellation and exact profile cleanup.
The historical evidence ZIP contains 105 SHA-256-verified payload
entries, including 59 TRX files.

The current session kept the host ACLs and installed toolchain permissions.
Hyper-V inventory returned an authorization error and a usable isolated
Windows Sandbox was not found. The historical ACL backend decision and
the observational grant-tree preflight are recorded in [REVIEW](REVIEW.md).
The preflight checks links and reparse points on a quiescent tree.

Effective staging admission, same-user exclusion and the proposed
restricting-SID DACL are still unqualified. Grant-time alias safety,
protected descriptors, runtime dependency closure, controller termination
during admission, partial-grant and cleanup failure settlement, and the
complete external-canary matrix remain release gates. Run owner-controlled
native access checks against private disposable fixtures before giving an
executable checkpoint production authority. Keep conservative failure
diagnostics from each observation.

```json
{
  "productionReplay": false,
  "trustedCrossRunAcceptance": false
}
```
