# Type qualification

Run `npm run test:types` with TypeScript 5.8 or newer available on PATH (the contract suite is independent of Node's runtime type stripping). It checks shared contracts and compile-time negative cases, not the complete legacy implementation or native SDK bindings. The offline npm lock and vendor archives remain unchanged. The compiler must be provisioned separately on a machine without it. No type errors are suppressed except explicit negative test cases that must fail compilation.

CI runs a separate mandatory TypeScript 5.8.3 step using npm exec before the offline install. This CI-only toolchain acquisition may use the npm registry; local offline development requires a pre-provisioned compiler. Do not fetch a compiler during the offline Harness install. Full strict checking of both adapters and core requires typed native SDK boundaries and incremental migration.

The strict suite also includes the core activation-phase selector and test-result inventory. Their negative type cases ensure that phase modes and executed test identities cannot silently change to non-string values, and that inventory rows include their identities. The frozen-proposal mode constant is shared with the agent contract rather than requiring a runtime dependency on proposal implementation.
