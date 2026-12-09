using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Text;
using System.Security.Cryptography;
using System.Text.Json;
using Microsoft.Build.Graph;
using Microsoft.Build.Evaluation;
using Microsoft.Build.Framework;

namespace Harness.NativeTasks;

// Compile against the same installed .NET SDK, not RoslynCodeTaskFactory's
// default reference assemblies (which may target a different runtime).
public sealed class ReadEvaluatedGraph : Microsoft.Build.Utilities.Task
{
    [Required] public string Entry { get; set; } = "";
    [Required] public string OutputFile { get; set; } = "";
    public override bool Execute()
    {
        try
        {

        var records = new List<string>();
        long bytes = 0;
        Action<string,string[]> emit = (kind, values) => {
            var line = kind + "\t" + string.Join("\t", values.Select(v => Convert.ToBase64String(Encoding.UTF8.GetBytes(v ?? ""))));
            bytes += line.Length + 1;
            if (records.Count >= 100000 || bytes > 16 * 1024 * 1024)
                throw new InvalidOperationException("Harness evaluated graph exceeds budget.");
            records.Add(line);
        };
        if (!Path.IsPathRooted(Entry) || !Path.IsPathRooted(OutputFile) || File.Exists(OutputFile))
            throw new InvalidOperationException("Absolute input and fresh graph output required.");
        using (var collection = new ProjectCollection())
        {
            var graph = new ProjectGraph(Entry, collection);
            if (graph.ProjectNodes.Count > 256)
                throw new InvalidOperationException("Harness graph exceeds project budget.");
            emit("header", new[] { "1", Path.GetFullPath(Entry) });
            string[] environmentNames =
            {
                "PATH", "DOTNET_ROOT", "DOTNET_HOST_PATH", "DOTNET_MULTILEVEL_LOOKUP", "DOTNET_ADDITIONAL_DEPS",
                "DOTNET_SHARED_STORE", "DOTNET_STARTUP_HOOKS", "MSBuildSDKsPath", "MSBUILD_EXE_PATH", "MSBuildExtensionsPath",
                "MSBuildUserExtensionsPath", "MSBuildEnableWorkloadResolver", "MSBUILDDISABLENODEREUSE",
                "NUGET_PACKAGES", "NUGET_FALLBACK_PACKAGES", "NUGET_PLUGIN_PATHS", "LANG", "LC_ALL"
            };
            var environment = new { Runtime = Environment.Version.ToString(), Settings = environmentNames.Select(Environment.GetEnvironmentVariable) };
            emit("environment", new[] { Convert.ToHexStringLower(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(environment))) });
            foreach (var node in graph.ProjectNodes)
            {
                var p = node.ProjectInstance;
                var tfm = p.GetPropertyValue("TargetFramework");
                emit("node", new[] { p.FullPath, string.IsNullOrEmpty(tfm) ? "<outer>" : tfm });
                foreach (var name in new[] { "TargetFramework", "TargetFrameworks", "TargetFrameworkVersion", "Configuration", "Platform", "RuntimeIdentifier", "RuntimeIdentifiers", "LangVersion", "DefineConstants", "Nullable", "Optimize", "AllowUnsafeBlocks", "CheckForOverflowUnderflow", "WarningsAsErrors", "NoWarn", "AssemblyName", "OutputType", "TargetPath", "TargetRefPath", "ProjectAssetsFile", "NuGetLockFilePath", "MSBuildSDKsPath", "MSBuildToolsPath", "MSBuildExtensionsPath", "MSBuildToolsVersion", "CustomAfterMicrosoftCommonTargets" })
                    emit("property", new[] { name, p.GetPropertyValue(name) });
                foreach (var global in p.GlobalProperties.OrderBy(k => k.Key, StringComparer.Ordinal))
                    emit("property", new[] { "global:" + global.Key, global.Value });
                foreach (var path in p.ImportPaths.Distinct(StringComparer.Ordinal))
                    emit("import", new[] { path });
                foreach (var kind in new[] { "Compile", "EmbeddedResource", "AdditionalFiles", "AnalyzerConfigFiles", "ProjectReference", "Reference", "Analyzer", "PackageReference" })
                {
                    foreach (var item in p.GetItems(kind))
                    {
                        var path = kind == "PackageReference" ? "" : kind == "Reference" ? item.GetMetadataValue("HintPath") : item.GetMetadataValue("FullPath");
                        if (!string.IsNullOrEmpty(path) && !Path.IsPathRooted(path))
                            path = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(p.FullPath) ?? throw new InvalidOperationException("Missing project directory"), path));
                        emit("item", new[] { kind, item.EvaluatedInclude, path });
                        foreach (var name in new[] { "Aliases", "Link", "Version", "Private", "PrivateAssets", "IncludeAssets", "ExcludeAssets", "ReferenceOutputAssembly", "SetTargetFramework", "AdditionalProperties", "GlobalPropertiesToRemove", "TargetFramework" })
                        {
                            var value = item.GetMetadataValue(name);
                            if (!string.IsNullOrEmpty(value)) emit("metadata", new[] { name, value });
                        }
                    }
                }
                foreach (var reference in node.ProjectReferences)
                    emit("reference", new[] { reference.ProjectInstance.FullPath });
                emit("end", new[] { p.FullPath });
            }
            emit("done", new[] { graph.ProjectNodes.Count.ToString(System.Globalization.CultureInfo.InvariantCulture) });
        }
        using (var stream = new FileStream(OutputFile, FileMode.CreateNew, FileAccess.Write, FileShare.None))
        using (var writer = new StreamWriter(stream, new UTF8Encoding(false)))
            foreach (var line in records) writer.WriteLine(line);
            return true;
        }
        catch (Exception error) { Log.LogErrorFromException(error); return false; }
    }
}
