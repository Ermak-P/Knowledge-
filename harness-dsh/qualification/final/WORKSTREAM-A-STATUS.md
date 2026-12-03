# Workstream A · Functional and DSH status

**BLOCKED.** All positive results in this workstream are
`security-unqualified`.

The native fixture runs the existing Host-controlled repair protocol with
an authored candidate and oracle. It requires a successful semantic check,
a genuine re-RED against the original scaffold, a targeted negative
control, and GREEN against the correct implementation. Each of the six
requirement kinds has an authored deterministic production mutant. The
test candidate bytes stay identical, and a test failure from a different
test, a changed inventory, or a different requirement blocks the repair.
Independent verification consumes re-RED, negative and GREEN digests.

The reservation checks the exact frozen test in the checkpoint and binds
the candidate to a durable phase chain. Startup reports unfinished work
and its last persisted phase, including across run IDs. Publication
coverage is 100% lines, 100% functions and 70.21% branches. The tests
exercise stale inputs, unexpected candidate digests, receipt invalidation,
later edits and failed fresh verification. Only the existing single-file
publisher is in scope for the exercised success path.

The Windows authored NUnit run completed all six scenarios and fresh
post-publication checks, 7/7 including the parent test. Actual negative
controls took 12.1–13.0 seconds each in that run. The run started before
the durable phase chain was added. Store and policy regressions exercised
the new phase chain separately. The full archive drivers verify the
combined tree.

The standalone deterministic DSH smoke uses an actual native spawned
Testing child, a restricted tool view and the same structured output
schema as production. A real Ollama `qwen3.5:2b` child also invoked
`structured_output`. Earlier attempts returned a blocked proposal after
identifying the wrong expected value. The latest run and exact verdict
are included in the local evidence packet. The historical port 9931
refused connections. No full provider-driven Planning-to-Completed
lifecycle was established.

The production test-defect route persists an unverified proposal. The
production repair adapter, qualified executable checkpoint, structured
Coding and initial Testing authoring, semantic assertion-strength
verification, independent post-publication review, and accepted complete
model-driven matrix are open. Full automatic restart/resume is open.
Recovery currently preserves evidence and blocks uncertain operations.
