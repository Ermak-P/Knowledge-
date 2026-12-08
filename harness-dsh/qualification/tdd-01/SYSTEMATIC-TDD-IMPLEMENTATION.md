# Systematic TDD — current implementation

The earlier [implementation and measured results](https://github.com/Ermak-P/Knowledge-/blob/501e78ba6bfa63f2965286f87058c28aad01a4a5/harness-dsh/qualification/tdd-01/SYSTEMATIC-TDD-IMPLEMENTATION.md) describe retired experiments, not the current contract. The analyzer matrix remains in [README.md](README.md).

Current Testing owns compilation and actual RED; Verification independently checks coverage and diagnoses actual GREEN failures. Production defects return to Coding; confirmed test defects return to Testing via the bounded task-local source restoration described in [TESTING-QUALITY.md](../../docs/TESTING-QUALITY.md). No persistent executable checkpoint, historical environment replay, publication journal or diagnostic result cache remains. Live semantic compilation and observed compiler provenance are optional independent observations, not substitutes for test evidence.

## Configuration

See [SETTINGS.md](../../docs/SETTINGS.md) and the [native qualification procedure](../final/README.md). Removed checkpoint and frozen-proposal settings are not accepted.

## Verification

Run `npm test`, `npm run test:systematic-tdd`, and `npm run test:systematic-native`. The native suite runs genuine RED, failed GREEN, corrected RED, negative controls and GREEN in disposable fixture repositories. The normal lifecycle regression tests cover successful Testing restart, unchanged tests, missing cases, invalid RED, and blocked rollback. Actual Windows/DSH/IPM validation of the current restart remains an acceptance gate.
