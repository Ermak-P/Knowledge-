using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Build.Framework;
using Microsoft.Build.Logging;

namespace Harness.NativeTasks;

// Observe the actual Csc task invocations using the SDK's event replay API.
// This is deliberately not a proof of all files read by arbitrary build
// tasks, generators or runtime code. Never promote a binlog to replay authority.
public sealed class ReadCompilerInputs : Microsoft.Build.Utilities.Task
{
    [Required] public string Binlog { get; set; } = "";
    [Required] public string OutputFile { get; set; } = "";

    private const long MaxLog = 64L * 1024 * 1024;
    private const long MaxInput = 512L * 1024 * 1024;
    private static readonly HashSet<string> FileParameters = new(StringComparer.OrdinalIgnoreCase)
    {
        "Sources", "References", "Analyzers", "AdditionalFiles", "AnalyzerConfigFiles",
        "EmbeddedFiles", "Resources", "LinkResources", "Win32Resource", "Win32Icon",
        "Win32Manifest", "SourceLink", "KeyFile", "RuleSet", "CompilerResponseFile",
        "ApplicationConfiguration"
    };
    private sealed class Invocation
    {
        public required string Project { get; init; }
        public bool Finished { get; set; }
        public List<object> Parameters { get; } = [];
        public HashSet<string> Names { get; } = new(StringComparer.OrdinalIgnoreCase);
    }
    private static string ContextKey(BuildEventContext? c)
    {
        if (c is null || c.TaskId < 0) throw new InvalidDataException("Missing compiler task context.");
        return $"{c.NodeId}:{c.ProjectContextId}:{c.TargetId}:{c.TaskId}";
    }
    private static string HashText(string text) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(text)));

    public override bool Execute()
    {
        try
        {
            if (!Path.IsPathFullyQualified(Binlog) || !Path.IsPathFullyQualified(OutputFile) ||
                File.Exists(OutputFile) || Directory.Exists(OutputFile))
                throw new InvalidDataException("Require absolute input and fresh output.");
            var logInfo = new FileInfo(Binlog);
            if (!logInfo.Exists || logInfo.Length <= 0 || logInfo.Length > MaxLog ||
                (logInfo.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new InvalidDataException("Invalid or oversized binlog.");

            var active = new Dictionary<string, Invocation>();
            var finished = new List<Invocation>();
            var files = new Dictionary<string, (string Digest, long Bytes)>(StringComparer.Ordinal);
            int events = 0, items = 0, builds = 0;
            long bytes = 0, parameterBytes = 0;
            bool success = false;
            var deadline = System.Diagnostics.Stopwatch.StartNew();
            void Guard()
            {
                if (deadline.Elapsed > TimeSpan.FromSeconds(60))
                    throw new InvalidDataException("Compiler observation timed out.");
            }
            (string Digest, long Bytes) Seal(string path)
            {
                Guard();
                if (files.TryGetValue(path, out var old)) return old;
                var f = new FileInfo(path);
                if (!f.Exists || (f.Attributes & FileAttributes.ReparsePoint) != 0 ||
                    files.Count >= 20000 || f.Length > MaxInput - bytes)
                    throw new InvalidDataException("Missing, redirected or oversized compiler input: " + path);
                var length = f.Length;
                var modified = f.LastWriteTimeUtc;
                using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);
                var digest = Convert.ToHexStringLower(SHA256.HashData(stream));
                f.Refresh();
                if (length != stream.Length || length != f.Length || modified != f.LastWriteTimeUtc)
                    throw new InvalidDataException("Compiler input changed: " + path);
                bytes += length;
                files.Add(path, (digest, length));
                return (digest, length);
            }
            using var binlogStream = new FileStream(Binlog, FileMode.Open, FileAccess.Read, FileShare.Read);
            var logDigest = Convert.ToHexStringLower(SHA256.HashData(binlogStream));
            var replay = new BinaryLogReplayEventSource();
            replay.AnyEventRaised += (_, e) =>
            {
                Guard();
                if (++events > 2000000) throw new InvalidDataException("Binlog event budget exceeded.");
                switch (e)
                {
                    case BuildFinishedEventArgs build:
                        builds++; success = build.Succeeded;
                        break;
                    case TaskStartedEventArgs start when
                        string.Equals(start.TaskName, "Csc", StringComparison.OrdinalIgnoreCase) ||
                        start.TaskName?.EndsWith(".Csc", StringComparison.OrdinalIgnoreCase) == true:
                    {
                        var key = ContextKey(start.BuildEventContext);
                        if (active.Count + finished.Count >= 256 || string.IsNullOrEmpty(start.ProjectFile) ||
                            !Path.IsPathFullyQualified(start.ProjectFile) ||
                            !active.TryAdd(key, new Invocation { Project = Path.GetFullPath(start.ProjectFile) }))
                            throw new InvalidDataException("Invalid or duplicate Csc context.");
                        break;
                    }
                    case TaskParameterEventArgs parameter when parameter.Kind == TaskParameterMessageKind.TaskInput:
                    {
                        var context = parameter.BuildEventContext;
                        if (context is null || context.TaskId < 0 || !active.TryGetValue(ContextKey(context), out var invocation))
                            break;
                        var name = string.IsNullOrEmpty(parameter.ParameterName) ? parameter.ItemType : parameter.ParameterName;
                        if (string.IsNullOrWhiteSpace(name) || name.Length > 128 ||
                            invocation.Parameters.Count >= 256 || !invocation.Names.Add(name))
                            throw new InvalidDataException("Missing or duplicate Csc parameter.");
                        var values = new List<object>();
                        if (parameter.Items is not null)
                        foreach (var item in parameter.Items)
                        {
                            Guard();
                            if (++items > 100000) throw new InvalidDataException("Compiler parameter item budget exceeded.");
                            string value = item is ITaskItem taskItem ? taskItem.ItemSpec : item?.ToString() ?? "";
                            parameterBytes += Encoding.UTF8.GetByteCount(value);
                            if (parameterBytes > 16 * 1024 * 1024) throw new InvalidDataException("Compiler parameter byte budget exceeded.");
                            // Hash scalar settings; do not export raw compiler options or arbitrary metadata.
                            if (FileParameters.Contains(name) && !string.IsNullOrWhiteSpace(value))
                            {
                                var directory = Path.GetDirectoryName(invocation.Project)!;
                                var path = Path.GetFullPath(value, directory);
                                var file = Seal(path);
                                // Aliases and embedding/link metadata can influence compilation.
                                var metadata = new SortedDictionary<string, string>(StringComparer.Ordinal);
                                if (item is ITaskItem ti)
                                    foreach (var key in new[] { "Aliases", "EmbedInteropTypes", "LogicalName", "Link", "Access" })
                                        metadata[key] = ti.GetMetadata(key);
                                values.Add(new { Path = path, Sha256 = file.Digest, Bytes = file.Bytes,
                                    MetadataHash = HashText(JsonSerializer.Serialize(metadata)) });
                            }
                            else values.Add(new { ValueHash = HashText(value) });
                        }
                        invocation.Parameters.Add(new { Name = name, Count = values.Count, Values = values });
                        break;
                    }
                    case TaskFinishedEventArgs end:
                    {
                        var context = end.BuildEventContext;
                        if (context is null || context.TaskId < 0 || !active.Remove(ContextKey(context), out var invocation))
                            break;
                        if (!end.Succeeded || !invocation.Names.Contains("Sources") || !invocation.Names.Contains("References"))
                            throw new InvalidDataException("Incomplete or failed Csc invocation.");
                        invocation.Finished = true;
                        finished.Add(invocation);
                        break;
                    }
                }
            };
            replay.Replay(Binlog);
            if (builds != 1 || !success || active.Count != 0 || finished.Count == 0)
                throw new InvalidDataException("No complete successful compiler observation.");
            var report = new
            {
                SchemaVersion = 1, Status = "observed", ReplayEligible = false,
                Reason = "Csc task input observation only; generator execution, arbitrary IO, runtime closure and pre-build identity are not proven.",
                BinlogSha256 = logDigest, CompilerInvocations = finished, FileCount = files.Count, Bytes = bytes
            };
            var data = JsonSerializer.SerializeToUtf8Bytes(report, new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.CamelCase });
            if (data.Length > 32 * 1024 * 1024) throw new InvalidDataException("Compiler observation output exceeds budget.");
            using var output = new FileStream(OutputFile, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            output.Write(data); output.Flush(true);
            return true;
        }
        catch (Exception error) { Log.LogErrorFromException(error); return false; }
    }
}
