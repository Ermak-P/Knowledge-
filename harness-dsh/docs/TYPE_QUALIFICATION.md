# Type qualification

Run `npm run test:types` with TypeScript 5.8 or newer available on PATH (the contract suite is independent of Node's runtime type stripping). It checks shared contracts and compile-time negative cases, not the complete legacy implementation or native SDK bindings. The offline npm lock and vendor archives remain unchanged. The compiler must be provisioned separately on a machine without it. No type errors are suppressed except explicit negative test cases that must fail compilation.

For CI, provision a pinned compiler in a separate tools directory or use a controlled runner image with TypeScript installed; run the command as a required check. Do not fetch a compiler during the offline Harness install. Full strict checking of both adapters and core requires typed native SDK boundaries and incremental migration.
