# Dependency audit

[DEPENDENCIES.csv](DEPENDENCIES.csv) covers all 344 non-root lock entries. It records dependency roles, lock paths, sources, licenses, lifecycle flags, platform and engine requirements, and declared peers. The 30 production lock entries resolve to 29 unique local archives (two Apache-2.0 and 27 MIT). The remaining 314 entries are development-only. All 344 non-root entries resolve to 296 unique checked-in tarballs. The source lockfile uses only `file:vendor/` archive references and pins their SHA-512 digests. See [archive provenance](../vendor/UPSTREAM.md) and [SHA-256 checksums](../vendor/SHA256SUMS).

The exact verification archive declares legacy Goal plugin peers. npm's default peer resolver would try to fetch incompatible or unavailable releases, including the legacy Goal package. Alternative D uses the library entry, and the Harness manifest declares the DSH packages used at runtime or in its test suites. The inventory lists peer ranges even where the resolver skips the peer. Keep `legacy-peer-deps=true` for the source installation and use the same setting when installing as an npm consumer.

## Installation and runtime paths

| Lifecycle entry | Inspected behavior |
| --- | --- |
| `@deepseek-ai/dsh-subprocess-local` postinstall | Sets the executable bit on a local node-pty helper when present. |
| `koffi` install | Selects a platform-specific registry optional package. If absent, CNoke can fall back to a local native build. The lock records the Windows x64 optional package. |
| `node-pty` install and postinstall | Checks registry tarball prebuilds and arranges local ConPTY files on Windows. The selected tarball ships Windows x64 and Linux x64 prebuilds. Missing prebuilds or forced source builds fall back to node-gyp, which may require compiler tools or an external Node headers download absent local headers. Keep optional packages and the prebuild path enabled. |
| `protobufjs` postinstall | Reads local package metadata for compatibility checks. |

The plugin loads Verification, Evidence, stalegreen, fast-xml-parser and XState from production dependencies. DSH and the native shell are supplied by the deployed host. The development tree supplies the standalone Cordis loader, DSH runtime and testkit components, native shell adapters and c8. Optional binaries for other operating systems or architectures are skipped by npm. The .NET tests restore from 25 original NuGet archives in `vendor/nuget/`, including the standard xUnit and NUnit fixture closures. The test fixture helpers use a local-only `NuGet.Config` and an isolated package cache under the fixture's ignored `obj/` directory. The fixture lockfiles pin dependency versions and content hashes. Knowledge acceptance uses a supplied Python executable and a disposable database. Live model inference is supplied by the configured DSH provider.

Run `npm ci --include=dev --offline` for full testing or `npm ci --omit=dev --offline` for runtime-only installation. Both use checked-in tarballs. The maintainer-only `tools/release/vendor-test-dependencies.mjs` fetches exact missing archives with SHA-512 verification when the lockfile is updated; it is not required on an offline consumer machine. The archive provenance records original npm URLs and license metadata, not a new independent legal audit of each package. See [Windows installation](INSTALL-WINDOWS.md).

## Current archive inventory

`npm run test:vendor` verifies the full checked-in archive inventory against the lockfile, SHA-256 manifest and SHA-512 integrities, including optional packages not installed on the current platform. It also reports the exact reduced Core/OpenCode archive closure. At the cleanup baseline all 296 npm tarballs were referenced; no archive is removed merely because it is not installed by the current host. NuGet archives remain independently governed by fixture lockfiles.
