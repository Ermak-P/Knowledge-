using Microsoft.Build.Framework;
using Microsoft.Build.Logging;
using System.Text.Json;

if (args.Length != 1 || !File.Exists(args[0]))
    throw new ArgumentException("Supply an actual MSBuild binary log.");
var replay = new BinaryLogReplayEventSource();
var collector = new DiagnosticCollector();
collector.Attach(replay);
replay.Replay(args[0]);
Console.WriteLine(collector.ToJson());

// Both arms use the official structured event API. Neither is used for
// production authorization until parity with the real compiler is proven.
public sealed record BuildDiagnostic(string Severity, string Code, string File,
    string Project, int Line, int Column, int EndLine, int EndColumn, string Message);

public sealed class DiagnosticCollector
{
    private readonly object gate = new();
    private readonly List<BuildDiagnostic> diagnostics = new();
    private bool finished, succeeded, overflow;
    public void Attach(IEventSource source)
    {
        source.ErrorRaised += (_, e) => Add(new("error", e.Code ?? "", e.File ?? "", e.ProjectFile ?? "",
            e.LineNumber, e.ColumnNumber, e.EndLineNumber, e.EndColumnNumber, e.Message ?? ""));
        source.WarningRaised += (_, e) => Add(new("warning", e.Code ?? "", e.File ?? "", e.ProjectFile ?? "",
            e.LineNumber, e.ColumnNumber, e.EndLineNumber, e.EndColumnNumber, e.Message ?? ""));
        source.BuildFinished += (_, e) => { lock (gate) { finished = true; succeeded = e.Succeeded; } };
    }
    private void Add(BuildDiagnostic diagnostic)
    {
        lock (gate)
        {
            if (diagnostics.Count >= 1024 || diagnostic.Message.Length > 8192) { overflow = true; return; }
            diagnostics.Add(diagnostic);
        }
    }
    public string ToJson()
    {
        lock (gate)
        {
            return JsonSerializer.Serialize(new { finished, succeeded, overflow, diagnostics,
                msbuild = typeof(IEventSource).Assembly.GetName().Version?.ToString() });
        }
    }
}

// MSBuild loads this public ILogger in the same actual build. The experiment
// records only bounded structured error/warning events, not arbitrary messages.
public sealed class QualificationLogger : ILogger
{
    private DiagnosticCollector? collector;
    public LoggerVerbosity Verbosity { get; set; } = LoggerVerbosity.Normal;
    public string? Parameters { get; set; }
    public void Initialize(IEventSource eventSource)
    {
        if (string.IsNullOrWhiteSpace(Parameters) || !Path.IsPathFullyQualified(Parameters))
            throw new LoggerException("An absolute qualification diagnostic path is required.");
        collector = new DiagnosticCollector();
        collector.Attach(eventSource);
    }
    public void Shutdown()
    {
        if (collector is not null && Parameters is not null)
        {
            using var stream = new FileStream(Parameters, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            using var writer = new StreamWriter(stream);
            writer.Write(collector.ToJson());
        }
    }
}
