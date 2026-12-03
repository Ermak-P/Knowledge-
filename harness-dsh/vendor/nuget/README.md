# Offline .NET test fixture packages

These are the original, unmodified NuGet archives restored from nuget.org for the checked-in .NET 10 acceptance fixtures, including transitive dependencies. Package versions and NuGet content hashes are pinned by the fixture projects' packages.lock.json files. SHA256SUMS records the archive bytes. Original package metadata, license expressions/files, and any notices are retained inside the archives. This is not a new independent license audit of every archive.

The NUnit qualification fixture pins NUnit 5.0.0, NUnit.Analyzers 4.15.0 and NUnit3TestAdapter 6.3.1. The original [NUnit](https://www.nuget.org/packages/NUnit/5.0.0), [analyzer](https://www.nuget.org/packages/NUnit.Analyzers/4.15.0) and [adapter](https://www.nuget.org/packages/NUnit3TestAdapter/6.3.1) packages passed `dotnet nuget verify --all`. The fixture verifies archive hashes before the first restore and seals the restored package inventory for replay.

The default xUnit and NUnit fixtures restore from this feed into isolated package caches. The installed .NET 10 SDK and native shell remain prerequisites. To update fixture dependencies, restore into a fresh package directory, retain the exact original `.nupkg` files, regenerate lockfiles and checksums, and verify an offline restore from this feed into a second empty cache.
