using System.Runtime.InteropServices;
using System.Collections.Immutable;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Operations;

namespace Knowledge.SemanticAnalyzer;

// The host supplies only immutable source texts and a conservative project model.
// Never load/evaluate a project here, execute targets, restore packages, run generators,
// emit binaries or contact a provider. A compilation with errors is a gap.
internal static class Program
{
    private const int MaxNodes = 100000, MaxEdges = 200000;
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };
    private static readonly SymbolDisplayFormat Format = SymbolDisplayFormat.FullyQualifiedFormat
        .WithMemberOptions(SymbolDisplayMemberOptions.IncludeContainingType | SymbolDisplayMemberOptions.IncludeParameters |
                           SymbolDisplayMemberOptions.IncludeType | SymbolDisplayMemberOptions.IncludeExplicitInterface)
        .WithParameterOptions(SymbolDisplayParameterOptions.IncludeType | SymbolDisplayParameterOptions.IncludeName |
                             SymbolDisplayParameterOptions.IncludeParamsRefOut);
    private sealed record Source(string Path, string Text);
    private sealed record Coordinates(int Line, int Column);
    private sealed record PackageReferenceFile(string Path, string Sha256, string Package, string Asset);
    private sealed record Project(string Path, string Assembly, string Target, string Configuration, string[] Constants,
        string Language, string Nullable, bool ImplicitUsings, bool AllowUnsafe, string Output, string[] References,
        string[] FrameworkRefs, Dictionary<string, Coordinates> ReferenceLocations, Source[] Files,
        PackageReferenceFile[]? ReferenceFiles = null, string[]? GlobalUsings = null);
    private sealed record Request(int Version, string InputId, Project[] Projects);
    private sealed record Proof(string Path, int Line, int Column);
    private sealed record Node(string Id, string Project, string Target, string Configuration, string DocumentationId,
        string Name, string Signature, string Kind, Proof[] Evidence, string Accessibility, TestInfo? Test);
    private sealed record TestInfo(string Framework, string FullName, string[] Attributes, bool IsTest, bool IsLifecycle);
    private sealed record Edge(string From, string To, string Kind, Proof Evidence);
    private sealed record Di(string? Caller, string Name, bool Resolved, string? Service, string? Implementation, Proof Evidence);
    private sealed record Gap(string Project, string Reason, string[]? Diagnostics = null);
    private sealed record Build(Project Project, CSharpCompilation Compilation, string[] Packs);
    private sealed class Unsupported(string reason) : Exception(reason) { }

    private static int Main()
    {
        Console.InputEncoding = new UTF8Encoding(false, true);
        Console.OutputEncoding = new UTF8Encoding(false, true);
        try
        {
            var request = JsonSerializer.Deserialize<Request>(Console.In.ReadToEnd(), Json)
                ?? throw new Unsupported("invalid-request");
            if (request.Version != 1 || request.Projects.Length > 256) throw new Unsupported("invalid-request");
            var projects = request.Projects.ToDictionary(p => p.Path, StringComparer.Ordinal);
            var assembly = request.Projects.ToDictionary(p => p.Assembly, StringComparer.OrdinalIgnoreCase);
            var builds = new Dictionary<string, Build>(StringComparer.Ordinal);
            var gaps = new Dictionary<string, Gap>(StringComparer.Ordinal);
            var visiting = new HashSet<string>(StringComparer.Ordinal);
            foreach (var p in request.Projects) BuildProject(p);

            Build? BuildProject(Project project)
            {
                if (builds.TryGetValue(project.Path, out var prior)) return prior;
                if (gaps.ContainsKey(project.Path)) return null;
                if (!visiting.Add(project.Path))
                {
                    gaps[project.Path] = new(project.Path, "cyclic-project-reference");
                    return null;
                }
                try
                {
                    var refs = new List<MetadataReference>();
                    var packs = new List<string>();
                    var dependencyPaths = new HashSet<string>(StringComparer.Ordinal);
                    var frameworkNames = new HashSet<string>(project.FrameworkRefs, StringComparer.Ordinal) { "Microsoft.NETCore.App" };
                    var packageFiles = new List<PackageReferenceFile>(project.ReferenceFiles ?? []);
                    var queue = new Queue<string>(project.References);
                    while (queue.TryDequeue(out var reference))
                    {
                        if (!dependencyPaths.Add(reference)) continue;
                        if (!projects.TryGetValue(reference, out var dependency) || BuildProject(dependency) is not Build built)
                            throw new Unsupported("project-reference-unavailable");
                        refs.Add(built.Compilation.ToMetadataReference());
                        frameworkNames.UnionWith(dependency.FrameworkRefs);
                        packageFiles.AddRange(dependency.ReferenceFiles ?? []);
                        foreach (var child in dependency.References) queue.Enqueue(child);
                    }
                    var frameworkFiles = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    foreach (var name in frameworkNames.Order(StringComparer.Ordinal))
                    {
                        var (version, files) = ReferencePack(name, project.Target);
                        packs.Add(name + "/" + version);
                        foreach (var file in files)
                            frameworkFiles.TryAdd(Path.GetFileName(file), file);
                    }
                    refs.AddRange(frameworkFiles.Values.Order(StringComparer.Ordinal).Select(f => MetadataReference.CreateFromFile(f)));
                    var packageHashes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                    long packageBytes = 0;
                    foreach (var file in packageFiles.OrderBy(f => f.Path, StringComparer.Ordinal))
                    {
                        var name = Path.GetFileName(file.Path);
                        if (frameworkFiles.ContainsKey(name)) continue; // framework reference pack wins
                        if (packageHashes.TryGetValue(name, out var previousHash))
                        {
                            if (previousHash != file.Sha256) throw new Unsupported("conflicting-nuget-compile-assets");
                            continue;
                        }
                        var info = new FileInfo(file.Path);
                        if (!info.Exists || info.Length > 512L * 1024 * 1024 - packageBytes || packageHashes.Count >= 512)
                            throw new Unsupported("nuget-compile-asset-budget");
                        var image = File.ReadAllBytes(file.Path);
                        packageBytes += image.Length;
                        if (packageBytes > 512L * 1024 * 1024 || Convert.ToHexString(SHA256.HashData(image)).ToLowerInvariant() != file.Sha256)
                            throw new Unsupported("nuget-compile-asset-changed");
                        // Read metadata from the hashed bytes, never load the assembly for execution.
                        refs.Add(MetadataReference.CreateFromImage(ImmutableArray.CreateRange(image)));
                        packageHashes.Add(name, file.Sha256);
                    }

                    var lang = project.Language.Equals("default", StringComparison.OrdinalIgnoreCase)
                        ? (int.Parse(project.Target[3..].Split('.')[0]) + 4).ToString() + ".0"
                        : project.Language;
                    if (!LanguageVersionFacts.TryParse(lang, out var language)) throw new Unsupported("language-version-unavailable");
                    var parse = new CSharpParseOptions(language, preprocessorSymbols: project.Constants);
                    var trees = project.Files.Select(f => CSharpSyntaxTree.ParseText(f.Text, parse, f.Path, Encoding.UTF8)).ToList();
                    if (project.ImplicitUsings)
                        trees.Add(CSharpSyntaxTree.ParseText(
                            "global using System; global using System.Collections.Generic; global using System.IO; " +
                            "global using System.Linq; global using System.Net.Http; global using System.Threading; global using System.Threading.Tasks;",
                            parse, "", Encoding.UTF8));
                    if (project.GlobalUsings is { Length: > 0 })
                        trees.Add(CSharpSyntaxTree.ParseText(string.Join("\n", project.GlobalUsings), parse, "", Encoding.UTF8));
                    var nullable = project.Nullable switch
                    {
                        "enable" => NullableContextOptions.Enable, "warnings" => NullableContextOptions.Warnings,
                        "annotations" => NullableContextOptions.Annotations, _ => NullableContextOptions.Disable
                    };
                    var output = project.Output == "library" ? OutputKind.DynamicallyLinkedLibrary :
                        project.Output == "winexe" ? OutputKind.WindowsApplication : OutputKind.ConsoleApplication;
                    var compilation = CSharpCompilation.Create(project.Assembly, trees, refs,
                        new CSharpCompilationOptions(output, allowUnsafe: project.AllowUnsafe, nullableContextOptions: nullable));
                    var errors = compilation.GetDiagnostics().Where(d => d.Severity == DiagnosticSeverity.Error)
                        .Select(d => d.Id).Distinct().Order(StringComparer.Ordinal).Take(32).ToArray();
                    if (errors.Length != 0)
                    {
                        gaps[project.Path] = new(project.Path, "compilation-errors", errors);
                        return null;
                    }
                    return builds[project.Path] = new(project, compilation, packs.ToArray());
                }
                catch (Unsupported error) { gaps[project.Path] = new(project.Path, error.Message); return null; }
                finally { visiting.Remove(project.Path); }
            }

            var nodes = new Dictionary<string, Node>(StringComparer.Ordinal);
            var edges = new HashSet<Edge>();
            var di = new HashSet<Di>();
            int unindexed = 0;
            string? SymbolId(ISymbol? symbol)
            {
                if (symbol is IMethodSymbol { ReducedFrom: not null } reduced) symbol = reduced.ReducedFrom;
                symbol = symbol?.OriginalDefinition;
                var doc = symbol?.GetDocumentationCommentId();
                return doc is not null && symbol?.ContainingAssembly is { } owner &&
                    assembly.TryGetValue(owner.Name, out var p) && builds.ContainsKey(p.Path)
                    ? Id(p, doc) : null;
            }
            string? Caller(SemanticModel model, SyntaxNode syntax)
            {
                for (var s = model.GetEnclosingSymbol(syntax.SpanStart); s is not null; s = s.ContainingSymbol)
                {
                    var id = SymbolId(s);
                    if (id is not null && nodes.ContainsKey(id)) return id;
                }
                return null;
            }
            void AddEdge(string? from, string? to, string kind, Proof proof, bool countMissing = false)
            {
                if (from is null || to is null || !nodes.ContainsKey(from) || !nodes.ContainsKey(to))
                {
                    if (countMissing) unindexed++;
                    return;
                }
                if (edges.Count >= MaxEdges) throw new Unsupported("semantic-edge-budget");
                edges.Add(new(from, to, kind, proof));
            }

            // First collect declarations for all successful project compilations.
            foreach (var (path, built) in builds.OrderBy(x => x.Key, StringComparer.Ordinal))
            {
                var p = built.Project;
                var projectId = Id(p, "P:" + path);
                nodes.Add(projectId, new(projectId, path, p.Target, p.Configuration, "P:" + path,
                    p.Assembly, p.Assembly, "project", new[] { new Proof(path, 1, 1) }, "NotApplicable", null));
                foreach (var tree in built.Compilation.SyntaxTrees.Where(t => t.FilePath.Length != 0))
                {
                    var model = built.Compilation.GetSemanticModel(tree);
                    foreach (var syntax in tree.GetRoot().DescendantNodes())
                    {
                        var symbol = Declare(model, syntax);
                        var id = SymbolId(symbol);
                        if (symbol is null || id is null) continue;
                        var proof = Span(syntax.GetLocation());
                        if (nodes.TryGetValue(id, out var existing))
                        {
                            if (!existing.Evidence.Contains(proof))
                                nodes[id] = existing with { Evidence = existing.Evidence.Append(proof).ToArray() };
                        }
                        else
                        {
                            if (nodes.Count >= MaxNodes) throw new Unsupported("semantic-symbol-budget");
                            nodes.Add(id, new(id, path, p.Target, p.Configuration, symbol.GetDocumentationCommentId()!,
                                symbol.Name, symbol.ToDisplayString(Format), Kind(symbol), new[] { proof },
                                symbol.DeclaredAccessibility.ToString(), NUnit(symbol)));
                        }
                    }
                }
            }
            // Then resolve relationships from bound symbols/operations, never
            // from a matching string or a model hypothesis.
            foreach (var (path, built) in builds.OrderBy(x => x.Key, StringComparer.Ordinal))
            {
                var p = built.Project;
                var projectId = Id(p, "P:" + path);
                foreach (var reference in p.References)
                    if (builds.TryGetValue(reference, out var dependency))
                    {
                        var location = p.ReferenceLocations[reference];
                        AddEdge(projectId, Id(dependency.Project, "P:" + reference), "project_reference", new(path, location.Line, location.Column));
                    }
                foreach (var tree in built.Compilation.SyntaxTrees.Where(t => t.FilePath.Length != 0))
                {
                    var model = built.Compilation.GetSemanticModel(tree);
                    foreach (var syntax in tree.GetRoot().DescendantNodes())
                    {
                        var declared = Declare(model, syntax);
                        if (declared is null && syntax is not InvocationExpressionSyntax && syntax is not BaseObjectCreationExpressionSyntax && syntax is not SimpleNameSyntax) continue;
                        var proof = Span(syntax.GetLocation());
                        var id = SymbolId(declared);
                        if (declared is not null && id is not null)
                        {
                            AddEdge(SymbolId(declared.ContainingType) ?? projectId, id, "declares", proof);
                            if (declared is INamedTypeSymbol type)
                            {
                                AddEdge(id, SymbolId(type.BaseType), "inherits", proof);
                                foreach (var iface in type.Interfaces)
                                    AddEdge(id, SymbolId(iface), "implements", proof);
                                foreach (var iface in type.AllInterfaces)
                                    foreach (var member in iface.GetMembers())
                                        if (type.FindImplementationForInterfaceMember(member) is { } implementation &&
                                            SymbolEqualityComparer.Default.Equals(implementation.ContainingType, type))
                                            AddEdge(SymbolId(implementation), SymbolId(member), "implements_member",
                                                implementation.Locations.FirstOrDefault(l => l.IsInSource) is Location location ? Span(location) : proof);
                            }
                            if (declared is IMethodSymbol method)
                                AddEdge(id, SymbolId(method.OverriddenMethod), "overrides", proof);
                        }
                        if (syntax is InvocationExpressionSyntax invocation)
                        {
                            var operation = model.GetOperation(invocation) as IInvocationOperation;
                            var caller = Caller(model, invocation);
                            AddEdge(caller, SymbolId(operation?.TargetMethod), "calls", proof, countMissing: true);
                            var name = invocation.Expression switch
                            {
                                MemberAccessExpressionSyntax member => member.Name.Identifier.ValueText,
                                SimpleNameSyntax simple => simple.Identifier.ValueText, _ => ""
                            };
                            if (name is "AddScoped" or "AddSingleton" or "AddTransient")
                            {
                                var target = operation?.TargetMethod;
                                var original = target?.ReducedFrom ?? target;
                                bool bound = original is not null && original.IsExtensionMethod &&
                                    original.ContainingType.ToDisplayString() == "Microsoft.Extensions.DependencyInjection.ServiceCollectionServiceExtensions" &&
                                    (original.ContainingAssembly.Name is "Microsoft.Extensions.DependencyInjection.Abstractions" or "Microsoft.Extensions.DependencyInjection") &&
                                    !assembly.ContainsKey(original.ContainingAssembly.Name);
                                var arguments = target is null ? ImmutableArray<ITypeSymbol>.Empty : target.TypeArguments;
                                var service = bound && arguments.Length >= 1 ? SymbolId(arguments[0]) : null;
                                var implementation = bound && arguments.Length == 2 ? SymbolId(arguments[1]) : null;
                                if (service is not null && !nodes.ContainsKey(service)) service = null;
                                if (implementation is not null && !nodes.ContainsKey(implementation)) implementation = null;
                                if (di.Count >= MaxEdges) throw new Unsupported("semantic-di-budget");
                                di.Add(new(caller, name, bound, service, implementation, proof));
                                if (bound && service is not null && implementation is not null)
                                    AddEdge(service, implementation, "di_registration", proof);
                            }
                        }
                        else if (syntax is SimpleNameSyntax nameSyntax)
                        {
                            var reference = model.GetSymbolInfo(nameSyntax).Symbol;
                            // Ordinary symbol references are distinct from calls.
                            if (reference is INamedTypeSymbol or IPropertySymbol or IFieldSymbol or IEventSymbol or IMethodSymbol)
                                AddEdge(Caller(model, nameSyntax), SymbolId(reference), "references", proof);
                        }
                        else if (syntax is BaseObjectCreationExpressionSyntax creation)
                        {
                            var operation = model.GetOperation(creation) as IObjectCreationOperation;
                            AddEdge(Caller(model, creation), SymbolId(operation?.Constructor), "calls", proof, countMissing: true);
                        }
                    }
                }
            }
            var result = new
            {
                version = 1, input_id = request.InputId,
                compiler = typeof(Compilation).Assembly.GetName().Version?.ToString() ?? "unknown",
                projects = builds.Values.OrderBy(b => b.Project.Path, StringComparer.Ordinal)
                    .Select(b => new { project = b.Project.Path, reference_packs = b.Packs }).ToArray(),
                gaps = gaps.Values.OrderBy(g => g.Project, StringComparer.Ordinal).ToArray(),
                symbols = nodes.Values.OrderBy(n => n.Id, StringComparer.Ordinal).ToArray(),
                edges = edges.OrderBy(e => e.From, StringComparer.Ordinal).ThenBy(e => e.To, StringComparer.Ordinal)
                    .ThenBy(e => e.Kind, StringComparer.Ordinal).ThenBy(e => e.Evidence.Path, StringComparer.Ordinal)
                    .ThenBy(e => e.Evidence.Line).ThenBy(e => e.Evidence.Column).ToArray(),
                di = di.OrderBy(d => d.Evidence.Path, StringComparer.Ordinal).ThenBy(d => d.Evidence.Line)
                    .ThenBy(d => d.Evidence.Column).ToArray(),
                unindexed_calls = unindexed
            };
            Console.WriteLine(JsonSerializer.Serialize(result, Json));
            return 0;
        }
        catch (Unsupported error)
        {
            Console.Error.WriteLine(error.Message);
            return 2;
        }
        catch (Exception)
        {
            // Do not echo user source, local paths or package credentials.
            Console.Error.WriteLine("semantic-analyzer-failed");
            return 1;
        }
    }

    private static TestInfo? NUnit(ISymbol symbol)
    {
        if (symbol is not (IMethodSymbol or INamedTypeSymbol)) return null;
        var attributes = symbol.GetAttributes()
            .Select(a => a.AttributeClass)
            .Where(a => a is not null && a.ContainingAssembly.Name.Equals("nunit.framework", StringComparison.OrdinalIgnoreCase)
                && a.ContainingNamespace.ToDisplayString() == "NUnit.Framework")
            .Select(a => a!.Name).Distinct().Order(StringComparer.Ordinal).ToArray();
        if (attributes.Length == 0) return null;
        bool test = symbol is IMethodSymbol && attributes.Any(a => a is "TestAttribute" or "TestCaseAttribute" or "TestCaseSourceAttribute" or "TheoryAttribute");
        bool lifecycle = symbol is IMethodSymbol && attributes.Any(a => a is "SetUpAttribute" or "TearDownAttribute" or "OneTimeSetUpAttribute" or "OneTimeTearDownAttribute");
        string name = symbol is IMethodSymbol method
            ? method.ContainingType.ToDisplayString() + "." + method.Name
            : symbol.ToDisplayString();
        return new("NUnit", name, attributes, test, lifecycle);
    }

    private static string Id(Project p, string doc) => "sym." + Convert.ToHexString(
        SHA256.HashData(Encoding.UTF8.GetBytes(string.Join("\0", p.Path, p.Target, p.Configuration, doc)))).ToLowerInvariant();
    private static Proof Span(Location location)
    {
        // Physical line, not a user-controlled #line mapping.
        var span = location.GetLineSpan();
        return new(span.Path, span.StartLinePosition.Line + 1, span.StartLinePosition.Character + 1);
    }
    private static ISymbol? Declare(SemanticModel model, SyntaxNode syntax) => syntax switch
    {
        BaseTypeDeclarationSyntax node => model.GetDeclaredSymbol(node),
        DelegateDeclarationSyntax node => model.GetDeclaredSymbol(node),
        MethodDeclarationSyntax node => model.GetDeclaredSymbol(node),
        ConstructorDeclarationSyntax node => model.GetDeclaredSymbol(node),
        OperatorDeclarationSyntax node => model.GetDeclaredSymbol(node),
        ConversionOperatorDeclarationSyntax node => model.GetDeclaredSymbol(node),
        PropertyDeclarationSyntax node => model.GetDeclaredSymbol(node),
        IndexerDeclarationSyntax node => model.GetDeclaredSymbol(node),
        EventDeclarationSyntax node => model.GetDeclaredSymbol(node),
        VariableDeclaratorSyntax node when model.GetDeclaredSymbol(node) is IFieldSymbol or IEventSymbol => model.GetDeclaredSymbol(node),
        _ => null
    };
    private static string Kind(ISymbol symbol) => symbol switch
    {
        INamedTypeSymbol t when t.IsRecord => t.IsValueType ? "record_struct" : "record",
        INamedTypeSymbol t => t.TypeKind.ToString().ToLowerInvariant(),
        IMethodSymbol m when m.MethodKind is MethodKind.Constructor or MethodKind.StaticConstructor => "constructor",
        IMethodSymbol => "method",
        IPropertySymbol => "property",
        IFieldSymbol => "field",
        IEventSymbol => "event",
        _ => throw new Unsupported("unsupported-symbol-kind")
    };
    private static (string Version, string[] Files) ReferencePack(string name, string target)
    {
        // Runtime path: <dotnet>/shared/Microsoft.NETCore.App/<version>/.
        var runtime = new DirectoryInfo(RuntimeEnvironment.GetRuntimeDirectory());
        var root = runtime.Parent?.Parent?.Parent?.FullName ?? throw new Unsupported("dotnet-root-unavailable");
        var pack = new DirectoryInfo(Path.Combine(root, "packs", name + ".Ref"));
        if (!pack.Exists) throw new Unsupported("reference-pack-unavailable");
        var major = int.Parse(target[3..].Split('.')[0]);
        var selected = pack.EnumerateDirectories().Select(d => (Directory: d, Version: Version.TryParse(d.Name, out var v) ? v : null))
            .Where(p => p.Version is not null && p.Version.Major == major && p.Version.Minor == 0 &&
                Directory.Exists(Path.Combine(p.Directory.FullName, "ref", target)))
            .OrderByDescending(p => p.Version).FirstOrDefault();
        if (selected.Directory is null) throw new Unsupported("reference-pack-unavailable");
        var files = Directory.GetFiles(Path.Combine(selected.Directory.FullName, "ref", target), "*.dll");
        if (files.Length == 0) throw new Unsupported("reference-pack-unavailable");
        return (selected.Directory.Name, files);
    }
}
