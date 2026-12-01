using System.Collections.Immutable;
using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Diagnostics;
using Microsoft.CodeAnalysis.Operations;

namespace Harness.SemanticFacts;

// Observation only, NOT an assertion-quality analyzer. It runs in the actual
// compiler, observes bound IOperation nodes, and emits bounded SARIF facts.
// No file writes, package installs, or decisions about business correctness.
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class SemanticFacts : DiagnosticAnalyzer
{
    private static readonly DiagnosticDescriptor FileFact = new(
        "DSHF0001", "Bound invocation facts", "{0}", "HarnessFacts",
        DiagnosticSeverity.Info, isEnabledByDefault: true);
    private static readonly DiagnosticDescriptor CompilationFact = new(
        "DSHF0002", "Compilation observation", "{0}", "HarnessFacts",
        DiagnosticSeverity.Info, isEnabledByDefault: true);
    private static readonly SymbolDisplayFormat Format = SymbolDisplayFormat.FullyQualifiedFormat
        .WithMemberOptions(SymbolDisplayMemberOptions.IncludeContainingType |
                           SymbolDisplayMemberOptions.IncludeParameters |
                           SymbolDisplayMemberOptions.IncludeType)
        .WithParameterOptions(SymbolDisplayParameterOptions.IncludeType |
                              SymbolDisplayParameterOptions.IncludeName |
                              SymbolDisplayParameterOptions.IncludeParamsRefOut);
    private static string? Display(ISymbol? s) => s?.ToDisplayString(Format);
    private static string Hash(string s) => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(s))).ToLowerInvariant();
    private const int MaxInvocations = 256;
    private const int MaxPayload = 96 * 1024;
    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics =>
        ImmutableArray.Create(FileFact, CompilationFact);

    public override void Initialize(AnalysisContext context)
    {
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None);
        context.EnableConcurrentExecution();
        context.RegisterCompilationStartAction(start =>
        {
            // The host creates exactly one scope file. Do not infer a test
            // from its name or treat arbitrary project files as instructions.
            var scopeFiles = start.Options.AdditionalFiles.Where(f =>
                string.Equals(Path.GetFileName(f.Path), "harness-semantic-scope.json",
                              StringComparison.OrdinalIgnoreCase)).ToArray();
            if (scopeFiles.Length != 1) return;
            var raw = scopeFiles[0].GetText(start.CancellationToken)?.ToString();
            if (raw is null || raw.Length > 128 * 1024) return;
            var spec = JsonSerializer.Deserialize<Scope>(raw);
            if (spec is null || spec.Version != 1 || spec.Files is null ||
                spec.Files.Length is < 1 or > 100 || spec.Files.Any(f => !Path.IsPathFullyQualified(f))) return;
            var comparer = OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal;
            var scoped = new HashSet<string>(spec.Files.Select(Path.GetFullPath), comparer);
            if (scoped.Count != spec.Files.Length) return;
            start.RegisterSemanticModelAction(c =>
            {
                var tree = c.SemanticModel.SyntaxTree;
                if (string.IsNullOrEmpty(tree.FilePath) || !scoped.Contains(Path.GetFullPath(tree.FilePath))) return;
                var root = tree.GetRoot(c.CancellationToken);
                var nodes = root.DescendantNodes().OfType<InvocationExpressionSyntax>().Take(MaxInvocations + 1).ToArray();
                var facts = new List<object>();
                bool complete = nodes.Length <= MaxInvocations;
                foreach (var syntax in nodes.Take(MaxInvocations))
                {
                    c.CancellationToken.ThrowIfCancellationRequested();
                    var op = c.SemanticModel.GetOperation(syntax, c.CancellationToken) as IInvocationOperation;
                    var span = syntax.GetLocation().GetLineSpan().StartLinePosition;
                    if (op is null)
                    {
                        facts.Add(new { line = span.Line + 1, column = span.Character + 1, resolved = false });
                        continue;
                    }
                    var method = op.TargetMethod;
                    var arguments = op.Arguments.Select(a => new
                    {
                        parameter = a.Parameter?.Name,
                        parameterType = Display(a.Parameter?.Type),
                        valueType = Display(a.Value.Type),
                        constant = Constant(a.Value),
                        conversion = a.InConversion.IsIdentity ? "identity" : a.InConversion.Exists ? "conversion" : "none",
                        kind = a.ArgumentKind.ToString()
                    }).ToArray();
                    facts.Add(new
                    {
                        line = span.Line + 1, column = span.Character + 1, resolved = true,
                        containing = Display(c.SemanticModel.GetEnclosingSymbol(syntax.SpanStart, c.CancellationToken)),
                        target = Display(method),
                        receiver = Display(op.Instance?.Type),
                        declaredReceiver = Display(method.ContainingType),
                        assembly = method.ContainingAssembly?.Identity.ToString(),
                        extension = method.IsExtensionMethod,
                        reducedFrom = Display(method.ReducedFrom),
                        returns = Display(method.ReturnType), arguments
                    });
                }
                var payload = JsonSerializer.Serialize(new
                {
                    version = 1, file = Path.GetFullPath(tree.FilePath),
                    sourceHash = Hash(tree.GetText(c.CancellationToken).ToString()), complete, facts
                });
                if (payload.Length > MaxPayload)
                    payload = JsonSerializer.Serialize(new { version = 1, file = Path.GetFullPath(tree.FilePath), complete = false, reason = "fact budget exceeded" });
                c.ReportDiagnostic(Diagnostic.Create(FileFact, root.GetLocation(), payload));
            });
            start.RegisterCompilationEndAction(c =>
            {
                var trees = c.Compilation.SyntaxTrees.Where(t => !string.IsNullOrEmpty(t.FilePath) &&
                    scoped.Contains(Path.GetFullPath(t.FilePath))).Select(t => Path.GetFullPath(t.FilePath)).ToArray();
                var payload = JsonSerializer.Serialize(new
                {
                    version = 1, assembly = c.Compilation.Assembly.Identity.ToString(),
                    compilerVersion = typeof(Compilation).Assembly.GetName().Version?.ToString(),
                    scopeHash = Hash(raw), complete = trees.Length == scoped.Count,
                    observedFiles = trees.OrderBy(p => p, StringComparer.Ordinal).ToArray()
                });
                if (payload.Length <= MaxPayload)
                    c.ReportDiagnostic(Diagnostic.Create(CompilationFact, Location.None, payload));
            });
        });
    }

    private static string? Constant(IOperation op)
    {
        var v = op.ConstantValue;
        if (!v.HasValue) return null;
        if (v.Value is null) return "null";
        // Keep only small values, preserve their type in the argument facts.
        var text = v.Value is IFormattable f ? f.ToString(null, CultureInfo.InvariantCulture) : v.Value.ToString();
        return text?.Length <= 256 ? text : null;
    }
    private sealed record Scope(int Version, string[] Files);
}
