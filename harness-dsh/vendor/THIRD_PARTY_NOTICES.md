# Third-party notices

The unmodified `@bpc-oss/dsh-evidence` and `@bpc-oss/dsh-verification` archives are copyright 2026 bpc-oss and distributed under the Apache License, Version 2.0. The original license and copyright notice remain in each tarball. [LICENSE-APACHE-2.0.txt](LICENSE-APACHE-2.0.txt) is a byte-for-byte copy of the pinned upstream root license and both archive licenses.

The pinned upstream tree and both tarball manifests were checked for license and NOTICE files. Each tarball contains its package metadata, compiled JavaScript, TypeScript declarations, a source map and the Apache license. The compiled entry points and mapped source lists contain upstream Evidence and Verification modules. Their dependencies, including Zod and the DSH peers, are external imports. The upstream repository also has a separate license for its vendored DSH Goal package. The reviewed tarballs contain no Goal package or bundled dependencies. There is no upstream NOTICE file to reproduce. The two archives may be redistributed unchanged with their licenses under Apache-2.0 section 4.

The Harness source includes ReproLab-derived classifiers with their original [license](../src/reprolab/LICENSE) and [attribution](../src/reprolab/README.md).

The unmodified `stalegreen@0.1.1` archive is copyright 2026 Pavan Gupta and distributed under the MIT License. Its original [license and copyright notice](LICENSE-stalegreen-MIT.txt) accompany the archive.

The unmodified `xstate@5.33.4` archive contains the MIT license and copyright notice for David Khourshid (2015).

The remaining production tarballs are distributed under MIT. Their upstream license and copyright notices are inside the archives where supplied. The `@nodable/entities@3.1.0` tarball omits a license file, so its [original MIT license](LICENSE-nodable-entities-MIT.txt) accompanies it. The license is from the [upstream commit recorded for that npm release](https://github.com/nodable/val-parsers/blob/ac48e7ea591da372be023a481875c747535812b3/LICENSE). See [UPSTREAM.md](UPSTREAM.md) for the archive sources.

Development tarballs are retained unchanged and verified against the pinned lockfile SHA-512 digests. See [UPSTREAM.md](UPSTREAM.md) and [the inventory](../DEPENDENCIES.csv) for the archive origins and declared licenses. Original license and notice files supplied in the tarballs are retained; the metadata is not a substitute for individual redistribution review.
