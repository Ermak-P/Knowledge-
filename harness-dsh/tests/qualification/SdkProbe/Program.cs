using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.VisualStudio.TestPlatform.ObjectModel;
using System.Text.Json;

static void Require(bool condition, string message)
{
    if (!condition) throw new InvalidOperationException(message);
}

var references = ((string?)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")
    ?? throw new InvalidOperationException("Runtime reference set unavailable"))
    .Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries)
    .Distinct()
    .Select(p => MetadataReference.CreateFromFile(p))
    .ToArray();

CSharpCompilation Compile(string name, string source, OutputKind kind, params MetadataReference[] extra) =>
    CSharpCompilation.Create(name, new[] { CSharpSyntaxTree.ParseText(source) },
        references.Cast<MetadataReference>().Concat(extra), new CSharpCompilationOptions(kind));

var invalid = Compile("InvalidMain", "public static class Program { public static int Main(string[] args, System.IO.TextReader reader) => 0; }", OutputKind.ConsoleApplication);
Require(invalid.GetEntryPoint(default) is null, "Invalid Main must not be selected");
Require(invalid.GetDiagnostics().Any(d => d.Id == "CS5001"), "Expected actual CS5001");

var legal = Compile("ValidMain", "public static class Program { public static int Main(string[] args) => 0; }", OutputKind.ConsoleApplication);
Require(legal.GetEntryPoint(default)?.Name == "Main", "Valid entry point not found");
Require(!legal.GetDiagnostics().Any(d => d.Severity == DiagnosticSeverity.Error), "Valid Main failed");

bool ConsumerCanCall(string access, bool friend)
{
    var attribute = friend ? "[assembly: System.Runtime.CompilerServices.InternalsVisibleTo(\"Consumer.Tests\")]" : "";
    var app = Compile("Producer", attribute + "namespace App { " + access + " static class Program { public static int Run() => 0; } }", OutputKind.DynamicallyLinkedLibrary);
    using var stream = new MemoryStream();
    var emitted = app.Emit(stream);
    Require(emitted.Success, "Fixture assembly failed: " + string.Join(";", emitted.Diagnostics));
    var consumer = Compile("Consumer.Tests", "public static class Consumer { public static int Call() => global::App.Program.Run(); }", OutputKind.DynamicallyLinkedLibrary, MetadataReference.CreateFromImage(stream.ToArray()));
    var errors = consumer.GetDiagnostics().Where(d => d.Severity == DiagnosticSeverity.Error).ToArray();
    if (errors.Length != 0) Require(errors.Any(d => d.Id == "CS0122"), "Unexpected consumer diagnostics: " + string.Join(";", errors.Select(e => e.ToString())));
    return errors.Length == 0;
}
Require(ConsumerCanCall("public", false), "Public API inaccessible");
Require(!ConsumerCanCall("internal", false), "Internal API unexpectedly accessible");
Require(ConsumerCanCall("internal", true), "Exact friend assembly not recognized");

// The actual TestPlatform object model distinguishes method identity from
// display text. This is a feasibility check, not adapter stability evidence.
var uri = new Uri("executor://qualification/v1");
var a = new TestCase("First.Tests.Case", uri, "Fixture.Tests.dll") { DisplayName = "Case" };
var b = new TestCase("Second.Tests.Case", uri, "Fixture.Tests.dll") { DisplayName = "Case" };
var again = new TestCase("First.Tests.Case", uri, "Fixture.Tests.dll") { DisplayName = "Different display" };
Require(a.Id != b.Id && a.Id == again.Id, "Default object-model test IDs failed fixture identity comparison");
Console.WriteLine(JsonSerializer.Serialize(new {
    status = "passed",
    roslyn = typeof(CSharpCompilation).Assembly.GetName().Version?.ToString(),
    vstestObjectModel = typeof(TestCase).Assembly.GetName().Version?.ToString(),
    entryPoint = true, crossAssembly = true, exactFriend = true, objectModelIdentity = true,
    limitation = "Synthetic compilation and TestCase construction only. Real adapter discovery/run IDs require TranslationLayer qualification."
}));
