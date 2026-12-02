using System;
using System.IO;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using Microsoft.Build.Framework;

namespace Harness.NativeTasks;

// No script execution or policy changes. Native File.Replace retains the
// actual previous file. Any uncertainty must retain the host's journal.
public sealed class PublishTestFile : Microsoft.Build.Utilities.Task
{
    [Required] public string Destination { get; set; } = "";
    [Required] public string Replacement { get; set; } = "";
    [Required] public string Backup { get; set; } = "";
    [Required] public string ExpectedHash { get; set; } = "";
    [Required] public string CandidateHash { get; set; } = "";

    private static string Hash(Stream stream)
    {
        stream.Position = 0;
        return Convert.ToHexStringLower(SHA256.HashData(stream));
    }
    private static string HashFile(string path)
    {
        using var stream = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read);
        return Hash(stream);
    }
    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }
    public override bool Execute()
    {
        try
        {
            Require(OperatingSystem.IsWindows(), "Native Windows replacement requires Windows");
            Require(Regex.IsMatch(ExpectedHash, "^[a-f0-9]{64}$") && Regex.IsMatch(CandidateHash, "^[a-f0-9]{64}$") && ExpectedHash != CandidateHash, "Invalid publication hashes");
            foreach (var path in new[] {Destination, Replacement, Backup})
                Require(Path.IsPathFullyQualified(path) && Path.GetFullPath(path) == path, "Publication requires canonical paths");
            Require(!File.Exists(Backup) && !Directory.Exists(Backup), "Publication backup already exists");
            Require(string.Equals(Path.GetPathRoot(Destination), Path.GetPathRoot(Replacement), StringComparison.OrdinalIgnoreCase) &&
                    string.Equals(Path.GetPathRoot(Destination), Path.GetPathRoot(Backup), StringComparison.OrdinalIgnoreCase), "Publication must remain on one volume");
            Require(HashFile(Replacement) == CandidateHash, "Replacement bytes changed");
            using (var source = File.Open(Destination, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete))
            {
                Require(Hash(source) == ExpectedHash, "Live test changed before native replacement");
                File.Replace(Replacement, Destination, Backup, ignoreMetadataErrors: false);
            }
            Require(HashFile(Backup) == ExpectedHash, "Concurrent file replacement detected; preserve actual backup");
            Require(HashFile(Destination) == CandidateHash, "Published test changed; preserve backup");
            Log.LogMessage(MessageImportance.High, "HARNESS_REPLACED_AND_BACKED_UP");
            return true;
        }
        catch (Exception error) { Log.LogErrorFromException(error); return false; }
    }
}
