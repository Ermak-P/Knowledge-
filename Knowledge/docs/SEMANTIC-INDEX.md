> Historical design notes. Not current setup or migration instructions; see [README](../README.md) for the SQL Server-only release.

# K12/K17 · Optional Roslyn semantic graph

K17 extends the original pilot. See [engineering knowledge operations](ENGINEERING-K17-K21.md) for explicit evaluated MSBuild/NuGet mode, separate committed working scope, incremental component reuse and impact/test/trace tools. The original safe Git-only mode described below remains the default.

The lexical Discovery pipeline remains the default and does **not** run
Roslyn when reading context, updating candidates or answering a greeting.
A second, explicitly requested semantic index observes declarations,
overload signatures, generic and partial types, inheritance, interface and
member implementation, overrides, project references, bound method and
constructor calls, and recognized generic DI registration calls. Lexical
syntax and bound compiler observations are distinct. A registration is
not evidence that a service is actually resolved at runtime.

## Install and use

Build the trusted analyzer from the Knowledge installation, not the
application repository. The project references the Roslyn compiler shipped
with the installed .NET SDK and needs no new NuGet package references.

```powershell
cd C:\LLM\Plugins\Knowledge
dotnet build .\tools\semantic-analyzer\Knowledge.SemanticAnalyzer.csproj -c Release
```

Assuming the Knowledge installation root above, configure its native DSH
plugin with the following additional setting (use your actual install path):

```yaml
semanticAnalyzer: C:/LLM/Plugins/Knowledge/tools/semantic-analyzer/bin/Release/net10.0/Knowledge.SemanticAnalyzer.dll
```

After `/knowledge-init` or `/knowledge-update`, run:

```text
/knowledge-semantic-index
/knowledge-semantic-index Product.sln
/knowledge-semantic-index {"solution":"Product.sln","configuration":"Release","target":"net10.0"}
```

The first form automatically selects the only eligible solution. No solution
or workspace is hardcoded in the plugin. Rebuild after a primary revision
change (the index never describes a dirty feature checkout).

The CLI alternative is:

```powershell
knowledge semantic-index --root C:\Git\UMUH --solution Product.sln --analyzer C:\LLM\Plugins\Knowledge\tools\semantic-analyzer\bin\Release\net10.0\Knowledge.SemanticAnalyzer.dll --configuration Debug --target net10.0
knowledge semantic-symbols --root C:\Git\UMUH --task Calculate --direction incoming --depth 2
```

`knowledge_symbols` is a readonly MCP and native DSH tool. All inputs:
`query` (simple name, documentation ID, full signature or symbol ID),
`configuration` (Debug by default), `target` (net10.0 by default), optional
`solution`, `project`, repo-relative `source_path` (e.g. from LSP),
`direction` (both/incoming/outgoing), `depth` (0–2; default 2),
`max_items` and `max_bytes`. Same-name symbols from different projects or
namespaces remain separate, so refine an ambiguous query rather than guess.
For impact analysis, `direction: incoming` traverses callers and implementing
members. LSP observations from a feature branch remain navigation hints only;
the verified output always identifies the primary commit/configuration/TFM.
A live C# LSP vs offline index comparison on the actual project is still
needed before treating the pilot as broadly qualified.

## Explicit coverage and safety

- The pilot constructs in-memory **Roslyn** compilations from exact source
  blobs in the verified primary snapshot. Only simple Microsoft.NET.Sdk
  projects, net8.0/net9.0/net10.0 with the matching installed reference packs,
  uniform Debug/Release project configuration, supported compiler properties,
  default source inclusion, project references and optional
  Microsoft.AspNetCore.App framework references are modeled.
- It is **not** a full MSBuild evaluator. Package references (including
  external generators/analyzers), custom SDKs, conditional expressions not
  explicitly supported, imported Directory.Build files, custom Compile
  elements, nested ambiguous projects and missing reference packs are
  reported as gaps. No guesses based on feature-branch obj/assets or
  arbitrary package-cache DLLs. Project load/compile errors never become
  verified symbols; dependent projects with missing references are skipped.
- No project build targets, generators, compiler analyzers from the project,
  package restore, execution of analyzed code, model calls or network access
  are performed. This is not evidence that an ordinary MSBuild build passes.
  The selected configuration and exact compiler/reference-pack versions
  belong to each snapshot. `#if` branches are evaluated by Roslyn with the
  modeled compiler symbols; inactive declarations are not emitted as symbols.
- Every declaration/edge has its own primary path, raw SHA-256, Git blob,
  physical line/column and revision. Symbol IDs additionally bind project,
  TFM, configuration and Roslyn documentation ID. A DI syntax observation
  is separate from a resolved registration edge; unrelated AddScoped methods
  cannot be promoted just because their spelling matches.
- Generated code, external-library symbol nodes and dynamic/reflection
  behavior are outside the index. Bound calls to unindexed targets are
  counted, not assumed absent; the graph is not a complete call graph.
- Derived SQLite data is stored under
  `.knowledge/tmp/semantic-index-v1.sqlite3` in separate snapshot, symbol
  and edge tables; rebuilding or deleting it cannot erase canonical
  records, candidates, revisions or receipts. A two-hop lookup is bounded
  by the item and byte budget, checks the current primary snapshot, validates
  the cache seal and verifies all returned source blobs. No canonical
  `depends_on` or `conflicts_with` relationships are created. Failed
  rebuilds preserve prior data; old graphs are never delivered as current.
  The sidecar is excluded from canonical backup/identity migration and can
  be regenerated. Do not delete it while an analysis is running.
- /knowledge-status shows the advisory semantic index state. Without a
  verified current index, `knowledge_symbols` returns a specific unavailable,
  partial or stale result and a lexical fallback. Absence of a symbol never
  proves absence in the actual project.

## Qualification

The separate Linux/Windows `roslyn-pilot` CI job builds the analyzer with
.NET SDK 10 and runs the real compiler test over a synthetic primary solution:
enum, struct, record/generics, partial types, overloaded methods, duplicate
namespaces, interface implementations, cross-project consumers, recognized
and fake DI, inactive #if declarations, separate Debug/Release configs,
and an intentionally unsupported project. Other tests exercise the host
protocol with an explicitly synthetic double, reject fabricated source
references, verify cache corruption and snapshot drift, and assert that
canonical SQLite bytes are unaffected.

To run locally after compiling:

```powershell
$env:KNOWLEDGE_ROSLYN_ANALYZER = (Resolve-Path .\tools\semantic-analyzer\bin\Release\net10.0\Knowledge.SemanticAnalyzer.dll).Path
python -m unittest discover -s tests -p test_semantic_index.py -v
```

Full evaluated MSBuild inputs and actual dependency packages on IPM/UMUH
remain a follow-up qualification/extension of this deliberately limited
offline pilot; unsupported input must be visibly partial rather than
silently approximated.
