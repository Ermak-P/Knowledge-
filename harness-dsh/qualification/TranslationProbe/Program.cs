using Microsoft.TestPlatform.VsTestConsole.TranslationLayer;
using Microsoft.VisualStudio.TestPlatform.ObjectModel;
using Microsoft.VisualStudio.TestPlatform.ObjectModel.Client;
using Microsoft.VisualStudio.TestPlatform.ObjectModel.Logging;
using System.Text.Json;
using System.Xml.Linq;

// Qualification only. The caller must supply disposable test assemblies;
// this is not a production runner or a process-isolation implementation.
if (args.Length != 2) throw new ArgumentException("Expected manifest and report paths.");
var input = JsonSerializer.Deserialize<ProbeInput>(File.ReadAllText(args[0]))
    ?? throw new ArgumentException("Invalid manifest.");
if (!File.Exists(input.ConsolePath) || input.Sources.Length == 0 ||
    input.Sources.Any(p => !Path.IsPathFullyQualified(p) || !File.Exists(p)) ||
    input.Extensions.Any(p => !Path.IsPathFullyQualified(p) || !File.Exists(p)))
    throw new ArgumentException("Use existing absolute SDK and fixture paths.");
Directory.CreateDirectory(input.ResultsDirectory);
var settings = new XElement("RunSettings",
    new XElement("RunConfiguration", new XElement("ResultsDirectory", input.ResultsDirectory)),
    new XElement("LoggerRunSettings", new XElement("Loggers",
        new XElement("Logger", new XAttribute("friendlyName", "trx"), new XAttribute("enabled", "true")))));
if (input.Framework is not null)
    settings.Element("RunConfiguration")!.Add(new XElement("TargetFrameworkVersion", input.Framework));
var wrapper = new VsTestConsoleWrapper(input.ConsolePath);
var handler = new RunHandler();
var discovery = new DiscoveryHandler();
try
{
    wrapper.StartSession();
    wrapper.InitializeExtensions(input.Extensions);
    wrapper.DiscoverTests(input.Sources, settings.ToString(), discovery);
    if (!discovery.Completed || discovery.Aborted || discovery.Overflow || discovery.Errors.Count != 0)
        throw new InvalidOperationException("Discovery incomplete or failed.");
    wrapper.RunTests(input.Sources, settings.ToString(), handler);
}
finally
{
    wrapper.EndSession();
}
File.WriteAllText(args[1], JsonSerializer.Serialize(new
{
    platformVersion = typeof(TestCase).Assembly.GetName().Version?.ToString(),
    discovery = new { discovery.Completed, discovery.Aborted, discovery.Total, discovery.Overflow, discovery.Rows, discovery.Errors },
    run = new { handler.Completed, handler.Aborted, handler.Canceled, handler.Overflow, handler.Rows, handler.Errors }
}, new JsonSerializerOptions { WriteIndented = true }));
return handler.Completed && !handler.Aborted && !handler.Canceled && !handler.Overflow && handler.Errors.Count == 0 ? 0 : 1;

record ProbeInput(string ConsolePath, string[] Sources, string[] Extensions, string ResultsDirectory, string? Framework);
record Identity(string Id, string Source, string Adapter, string Method, string Name);
record ResultRow(Identity Identity, string Outcome, string? Message);

abstract class Collector
{
    protected readonly object Gate = new();
    public bool Overflow { get; protected set; }
    public List<string> Errors { get; } = new();
    protected static Identity Identify(TestCase c, string? display = null) =>
        new(c.Id.ToString(), c.Source, c.ExecutorUri.ToString(), c.FullyQualifiedName, display ?? c.DisplayName);
    public void HandleRawMessage(string rawMessage) { }
    public void HandleLogMessage(TestMessageLevel level, string? message)
    {
        if (level != TestMessageLevel.Error) return;
        lock (Gate) {
            if (Errors.Count >= 100) Overflow = true;
            else Errors.Add(message ?? "TestPlatform error");
        }
    }
}
sealed class DiscoveryHandler : Collector, ITestDiscoveryEventsHandler
{
    public bool Completed { get; private set; }
    public bool Aborted { get; private set; }
    public long Total { get; private set; }
    public List<Identity> Rows { get; } = new();
    public void HandleDiscoveredTests(IEnumerable<TestCase>? cases)
    {
        lock (Gate) foreach (var c in cases ?? Array.Empty<TestCase>())
        {
            if (Rows.Count >= 100000) { Overflow = true; break; }
            Rows.Add(Identify(c));
        }
    }
    public void HandleDiscoveryComplete(long totalTests, IEnumerable<TestCase>? lastChunk, bool isAborted)
    {
        HandleDiscoveredTests(lastChunk);
        Completed = true; Aborted = isAborted; Total = totalTests;
    }
}
sealed class RunHandler : Collector, ITestRunEventsHandler
{
    public bool Completed { get; private set; }
    public bool Aborted { get; private set; }
    public bool Canceled { get; private set; }
    public List<ResultRow> Rows { get; } = new();
    public void HandleTestRunStatsChange(TestRunChangedEventArgs? chunk)
    {
        lock (Gate) foreach (var r in chunk?.NewTestResults ?? Array.Empty<TestResult>())
        {
            if (Rows.Count >= 100000) { Overflow = true; break; }
            Rows.Add(new(Identify(r.TestCase, r.DisplayName), r.Outcome.ToString(), r.ErrorMessage));
        }
    }
    public void HandleTestRunComplete(TestRunCompleteEventArgs args, TestRunChangedEventArgs? lastChunk,
        ICollection<AttachmentSet>? attachments, ICollection<string>? executorUris)
    {
        HandleTestRunStatsChange(lastChunk);
        Completed = true; Aborted = args.IsAborted; Canceled = args.IsCanceled;
        if (args.Error is not null) Errors.Add(args.Error.ToString());
    }
    public int LaunchProcessWithDebuggerAttached(TestProcessStartInfo info) => throw new NotSupportedException("Debugger launch is outside this probe.");
}
