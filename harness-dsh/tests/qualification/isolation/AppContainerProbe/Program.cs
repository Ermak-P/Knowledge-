// FINAL-04: disposable Windows qualification only; no production adapter.
// Based on the documented Win32 AppContainer process attribute, not a
// replacement sandbox engine. Existing outer Job Object owns all descendants.
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

[SupportedOSPlatform("windows")]
internal static class Program
{
    private static readonly JsonSerializerOptions JsonOptions = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
    private const uint TokenQuery = 0x0008;
    private const uint CreateSuspended = 4, CreateUnicodeEnvironment = 0x400, ExtendedStartupInfo = 0x80000, CreateNoWindow = 0x08000000;
    private const uint WaitObject0 = 0;
    private const int ErrorInsufficientBuffer = 122;
    private static string Quote(string s)
    {
        // Fixed paths and command arguments only; use proper Win32 argv quoting.
        var result = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char c in s)
        {
            if (c == '\\') { backslashes++; continue; }
            if (c == '"') result.Append('\\', backslashes * 2 + 1);
            else result.Append('\\', backslashes);
            result.Append(c);
            backslashes = 0;
        }
        return result.Append('\\', backslashes * 2).Append('"').ToString();
    }
    private static void Check(bool ok, string operation)
    {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error(), operation);
    }
    private static void Durable(string path, object value)
    {
        using var f = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
        JsonSerializer.Serialize(f, value, JsonOptions);
        f.Flush(true);
    }
    private static void RequirePrivateTree(string root)
    {
        // Independent native pre-grant check in addition to Node's inventory.
        // The caller owns the fresh tree and has not launched untrusted code.
        var pending = new Stack<string>();
        pending.Push(root);
        int count = 0;
        while (pending.TryPop(out string? path))
        {
            if (++count > 40000) throw new IOException("Grant inventory limit exceeded");
            var attrs = File.GetAttributes(path);
            if ((attrs & FileAttributes.ReparsePoint) != 0) throw new IOException("Reparse point in grant tree: " + path);
            if ((attrs & FileAttributes.Directory) != 0)
            {
                foreach (var child in Directory.EnumerateFileSystemEntries(path)) pending.Push(child);
            }
            else
            {
                using var h = File.OpenHandle(path, FileMode.Open, FileAccess.Read, FileShare.Read);
                Check(GetFileInformationByHandle(h, out var info), "GetFileInformationByHandle");
                if (info.NumberOfLinks != 1) throw new IOException("Shared file object in grant tree: " + path);
            }
        }
    }
    private static void Grant(string root, SecurityIdentifier sid, FileSystemRights rights)
    {
        // Only a freshly copied disposable root can arrive here. No grants
        // on the real workspace, installed SDK, existing cache, or profile.
        var d = new DirectoryInfo(root);
        var acl = d.GetAccessControl();
        acl.AddAccessRule(new FileSystemAccessRule(sid, rights,
            InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,
            PropagationFlags.None, AccessControlType.Allow));
        d.SetAccessControl(acl);
    }
    private static void LowLabel(string root)
    {
        // Use the OS's existing icacls utility for mandatory integrity
        // labels on writable disposable files. No changes outside this tree.
        var exe = Path.Combine(Environment.SystemDirectory, "icacls.exe");
        var si = new ProcessStartInfo(exe) { UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true };
        foreach (var a in new[] { root, "/setintegritylevel", "(OI)(CI)L", "/T", "/Q" }) si.ArgumentList.Add(a);
        using var p = Process.Start(si) ?? throw new IOException("Cannot start icacls");
        var output = p.StandardOutput.ReadToEndAsync();
        var error = p.StandardError.ReadToEndAsync();
        if (!p.WaitForExit(60000)) throw new TimeoutException("Private tree label operation timed out");
        if (p.ExitCode != 0) throw new IOException("Private tree label failed: " + output.GetAwaiter().GetResult() + error.GetAwaiter().GetResult());
    }
    private sealed record TokenFacts(bool IsAppContainer, string Sid, uint CapabilityCount);
    private static IntPtr TokenInfo(SafeAccessTokenHandle token, int kind)
    {
        var ok = GetTokenInformation(token, kind, IntPtr.Zero, 0, out int size);
        if (ok || Marshal.GetLastWin32Error() != ErrorInsufficientBuffer || size < 4 || size > 65536)
            throw new Win32Exception(Marshal.GetLastWin32Error(), "Token information size");
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try { Check(GetTokenInformation(token, kind, buffer, size, out _), "GetTokenInformation " + kind); return buffer; }
        catch { Marshal.FreeHGlobal(buffer); throw; }
    }
    private static TokenFacts ReadToken(IntPtr process)
    {
        Check(OpenProcessToken(process, TokenQuery, out var token), "OpenProcessToken");
        using (token)
        {
            IntPtr app = IntPtr.Zero, sid = IntPtr.Zero, caps = IntPtr.Zero;
            try
            {
                app = TokenInfo(token, 29); // TokenIsAppContainer
                if (Marshal.ReadInt32(app) == 0) return new(false, "", 0);
                sid = TokenInfo(token, 31); // TokenAppContainerSid
                caps = TokenInfo(token, 30); // TokenCapabilities
                return new(true, new SecurityIdentifier(Marshal.ReadIntPtr(sid)).Value, unchecked((uint)Marshal.ReadInt32(caps)));
            }
            finally
            {
                if (app != IntPtr.Zero) Marshal.FreeHGlobal(app);
                if (sid != IntPtr.Zero) Marshal.FreeHGlobal(sid);
                if (caps != IntPtr.Zero) Marshal.FreeHGlobal(caps);
            }
        }
    }
    private static void RequireToken(TokenFacts token, string sid)
    {
        if (!token.IsAppContainer || token.Sid != sid || token.CapabilityCount != 0)
            throw new InvalidOperationException("Unexpected process token: " + JsonSerializer.Serialize(token, JsonOptions));
    }
    private sealed record BoundaryCanaries(int Port, string RegistryPath, IntPtr Handle, string FileId);
    private static string RegistryCanaryPath(string profile) => "Software\\" + profile;
    private static string FileId(FileInfoNative file) => $"{file.VolumeSerial:x8}:{file.IndexHigh:x8}:{file.IndexLow:x8}";
    private static int Launch(string executable, string[] args, string cwd, string temp, string sdk, IntPtr sid, string expectedSid, BoundaryCanaries? canaries = null)
    {
        IntPtr size = IntPtr.Zero, attrs = IntPtr.Zero, capPtr = IntPtr.Zero, envPtr = IntPtr.Zero;
        bool initialized = false;
        ProcessInfo child = default;
        try
        {
            _ = InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
            if (size.ToInt64() <= 0 || size.ToInt64() > 65536) throw new IOException("Invalid attribute list size");
            attrs = Marshal.AllocHGlobal(size);
            Check(InitializeProcThreadAttributeList(attrs, 1, 0, ref size), "InitializeProcThreadAttributeList");
            initialized = true;
            var caps = new SecurityCapabilities { AppContainerSid = sid, Capabilities = IntPtr.Zero, CapabilityCount = 0, Reserved = 0 };
            capPtr = Marshal.AllocHGlobal(Marshal.SizeOf<SecurityCapabilities>());
            Marshal.StructureToPtr(caps, capPtr, false);
            Check(UpdateProcThreadAttribute(attrs, 0, new IntPtr(0x00020009), capPtr,
                new IntPtr(Marshal.SizeOf<SecurityCapabilities>()), IntPtr.Zero, IntPtr.Zero), "SECURITY_CAPABILITIES");
            // Explicit minimal environment, no credentials or ambient user paths.
            var systemRoot = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            var env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase)
            {
                ["SystemRoot"] = systemRoot, ["WINDIR"] = systemRoot,
                ["PATH"] = sdk + ";" + Environment.SystemDirectory,
                ["TEMP"] = temp, ["TMP"] = temp, ["USERPROFILE"] = temp,
                ["LOCALAPPDATA"] = temp, ["APPDATA"] = temp, ["DOTNET_CLI_HOME"] = temp,
                // NuGet.CoreCLR reads these variables directly. Give it a
                // private empty machine configuration namespace, not the
                // user's actual Program Files/ProgramData or credentials.
                ["PROGRAMFILES"] = Path.Combine(temp, "program-files"),
                ["PROGRAMFILES(X86)"] = Path.Combine(temp, "program-files-x86"),
                ["PROGRAMW6432"] = Path.Combine(temp, "program-files"),
                ["PROGRAMDATA"] = Path.Combine(temp, "program-data"),
                ["ALLUSERSPROFILE"] = Path.Combine(temp, "program-data"),
                ["HOME"] = temp,
                ["DOTNET_ADD_GLOBAL_TOOLS_TO_PATH"] = "0",
                ["NUGET_SCRATCH"] = Path.Combine(temp, "nuget-scratch"),
                ["DOTNET_ROOT"] = sdk, ["DOTNET_MULTILEVEL_LOOKUP"] = "0",
                ["DOTNET_CLI_UI_LANGUAGE"] = "en-US",
                ["DOTNET_CLI_TELEMETRY_OPTOUT"] = "1", ["DOTNET_NOLOGO"] = "1",
                ["DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE"] = "true", ["MSBuildEnableWorkloadResolver"] = "false",
                ["MSBUILDDISABLENODEREUSE"] = "1", ["NUGET_PACKAGES"] = Path.Combine(cwd, "obj", "nuget-packages"),
                ["NUGET_HTTP_CACHE_PATH"] = Path.Combine(temp, "nuget-http"),
                ["NUGET_PLUGINS_CACHE_PATH"] = Path.Combine(temp, "nuget-plugins"),
                ["VSTEST_ARTIFACTS_DIRECTORY"] = Path.Combine(temp, "vstest-artifacts"),
                ["HARNESS_APPCONTAINER_ROOT"] = Path.GetDirectoryName(cwd)!,
                ["HARNESS_APPCONTAINER_SID"] = expectedSid,
                ["HARNESS_JOB_CONTROLLER_PID"] = Environment.ProcessId.ToString(System.Globalization.CultureInfo.InvariantCulture)
            };
            if (canaries != null)
            {
                env["HARNESS_LOOPBACK_PORT"] = canaries.Port.ToString(System.Globalization.CultureInfo.InvariantCulture);
                env["HARNESS_REGISTRY_CANARY"] = canaries.RegistryPath;
            }
            envPtr = Marshal.StringToHGlobalUni(string.Join("\0", env.Select(kv => kv.Key + "=" + kv.Value)) + "\0\0");
            var startup = new StartupInfoEx { Startup = new StartupInfo { Cb = (uint)Marshal.SizeOf<StartupInfoEx>() }, AttributeList = attrs };
            var command = new StringBuilder(string.Join(" ", new[] { executable }.Concat(args).Select(Quote)));
            Check(CreateProcessW(executable, command, IntPtr.Zero, IntPtr.Zero, false,
                CreateSuspended | CreateUnicodeEnvironment | ExtendedStartupInfo | CreateNoWindow,
                envPtr, cwd, ref startup, out child), "CreateProcessW AppContainer");
            // No breakaway flag; the existing supervisor must own the host
            // and the new child before executing a single child instruction.
            Check(IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out bool hostInJob), "IsProcessInJob host");
            Check(IsProcessInJob(child.Process, IntPtr.Zero, out bool childInJob), "IsProcessInJob child");
            if (!hostInJob || !childInJob) throw new IOException("Qualification process escaped Job Object membership");
            var token = ReadToken(child.Process);
            RequireToken(token, expectedSid);
            if (canaries != null)
            {
                // Inspect the controlled suspended process from its launcher.
                // A matching handle slot may contain a different object.
                bool inherited = false;
                if (DuplicateHandle(child.Process, canaries.Handle, GetCurrentProcess(), out var duplicate, 0, false, 2))
                {
                    using (duplicate)
                        inherited = GetFileType(duplicate) == 1 && GetFileInformationByHandle(duplicate, out var file) && FileId(file) == canaries.FileId;
                }
                else if (Marshal.GetLastWin32Error() != 6) throw new Win32Exception(Marshal.GetLastWin32Error(), "Inspect inherited canary handle");
                Durable(Path.Combine(Path.GetDirectoryName(cwd)!, "handle-canary.json"), new { hostHandleInherited = inherited });
                if (inherited) throw new IOException("AppContainer inherited the host canary handle");
            }
            Console.WriteLine("APPCONTAINER_TOKEN:" + JsonSerializer.Serialize(token, JsonOptions));
            Check(ResumeThread(child.Thread) != uint.MaxValue, "ResumeThread");
            if (WaitForSingleObject(child.Process, 300000) != WaitObject0) throw new TimeoutException("AppContainer child did not settle");
            Check(GetExitCodeProcess(child.Process, out uint exit), "GetExitCodeProcess");
            return unchecked((int)exit);
        }
        finally
        {
            if (child.Process != IntPtr.Zero)
            {
                if (WaitForSingleObject(child.Process, 0) != WaitObject0)
                {
                    _ = TerminateProcess(child.Process, 1);
                    _ = WaitForSingleObject(child.Process, 5000);
                }
                _ = CloseHandle(child.Process);
            }
            if (child.Thread != IntPtr.Zero) _ = CloseHandle(child.Thread);
            if (initialized) DeleteProcThreadAttributeList(attrs);
            if (attrs != IntPtr.Zero) Marshal.FreeHGlobal(attrs);
            if (capPtr != IntPtr.Zero) Marshal.FreeHGlobal(capPtr);
            if (envPtr != IntPtr.Zero) Marshal.FreeHGlobal(envPtr);
        }
    }
    private static int Controller(string root, string node)
    {
        root = Path.GetFullPath(root);
        if (!Path.GetFileName(root).StartsWith("dsh-appcontainer-pilot-", StringComparison.Ordinal) ||
            File.ReadAllText(Path.Combine(root, "qualification-marker")) != "disposable AppContainer fixture")
            throw new IOException("Only a disposable qualification fixture is supported");
        var stage = Path.Combine(root, "workspace");
        var temp = Path.Combine(root, "private-temp");
        var sdk = Path.Combine(root, "sdk-copy");
        var feed = Path.Combine(root, "offline-feed");
        var dotnet = Path.Combine(sdk, "dotnet.exe");
        var dll = Path.Combine(stage, "probe", "Harness.AppContainerProbe.dll");
        foreach (string dir in new[] { stage, temp, sdk, feed }) RequirePrivateTree(dir);
        string name = "Harness.Qualification." + Guid.NewGuid().ToString("N");
        string ledger = Path.Combine(root, "profile-intent.json");
        Durable(ledger, new { profile = name, schemaVersion = 1, state = "create-intent" });
        IntPtr sid = IntPtr.Zero;
        try
        {
            int hr = CreateAppContainerProfile(name, "Harness qualification", "Disposable AppContainer probe", IntPtr.Zero, 0, out sid);
            if (hr != 0) throw new COMException("CreateAppContainerProfile failed", hr);
            if (sid == IntPtr.Zero) throw new IOException("No AppContainer SID returned");
            var identity = new SecurityIdentifier(sid);
            Durable(Path.Combine(root, "profile-created.json"), new { profile = name, sid = identity.Value });
            int duplicate = CreateAppContainerProfile(name, "Harness qualification", "Disposable AppContainer probe", IntPtr.Zero, 0, out IntPtr duplicateSid);
            if (duplicateSid != IntPtr.Zero) _ = FreeSid(duplicateSid);
            if (duplicate != unchecked((int)0x800700B7)) throw new COMException("Expected duplicate profile creation to fail with ERROR_ALREADY_EXISTS", duplicate);
            Durable(Path.Combine(root, "duplicate-profile.json"), new { rejected = true });
            Grant(stage, identity, FileSystemRights.Modify);
            Grant(temp, identity, FileSystemRights.Modify);
            Grant(sdk, identity, FileSystemRights.ReadAndExecute);
            Grant(feed, identity, FileSystemRights.ReadAndExecute);
            LowLabel(stage);
            LowLabel(temp);
            // Recheck aliases after grants; this is a qualification of a
            // quiescent private tree, not a race-free filesystem broker.
            foreach (string dir in new[] { stage, temp, sdk, feed }) RequirePrivateTree(dir);
            // Deliberate POST-grant aliases in the disposable fixture only.
            // The pre-grant checks above remain mandatory for every real tree.
            if (!Path.IsPathFullyQualified(node) || !Path.GetFileName(node).Equals("node.exe", StringComparison.OrdinalIgnoreCase))
                throw new IOException("Trusted local Node executable required for alias canaries");
            string aliasScript = "const fs=require('node:fs'),p=require('node:path');const [stage,live]=process.argv.slice(1);fs.linkSync(p.join(live,'protected.txt'),p.join(stage,'host-hardlink.txt'));fs.symlinkSync(live,p.join(stage,'host-junction'),'junction');";
            if (RunChildProcess(node, new[] { "-e", aliasScript, stage, Path.Combine(root, "protected-canary") },
                root, Path.Combine(root, "alias-setup.log")) != 0)
                throw new IOException("Host post-grant alias setup failed");
            var registryPath = RegistryCanaryPath(name);
            using (var key = Registry.CurrentUser.CreateSubKey(registryPath))
                key.SetValue("Qualification", "disposable-canary", RegistryValueKind.String);
            using var handle = File.OpenHandle(Path.Combine(root, "protected-canary", "protected.txt"), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            Check(GetFileInformationByHandle(handle, out var canaryFile), "Get inherited-handle canary identity");
            Check(SetHandleInformation(handle, 1, 1), "Mark canary handle inheritable");
            using var listener = new System.Net.Sockets.TcpListener(System.Net.IPAddress.Loopback, 0);
            listener.Start();
            int port = ((System.Net.IPEndPoint)listener.LocalEndpoint).Port;
            void CheckLocalListener()
            {
                using var client = new System.Net.Sockets.TcpClient();
                client.Connect(System.Net.IPAddress.Loopback, port);
                using var accepted = listener.AcceptTcpClient();
            }
            CheckLocalListener();
            var canaries = new BoundaryCanaries(port, registryPath, handle.DangerousGetHandle(), FileId(canaryFile));
            int exit = Launch(dotnet, new[] { dll, "child", root, identity.Value }, stage, temp, sdk, sid, identity.Value, canaries);
            CheckLocalListener();
            using var registryCheck = Registry.CurrentUser.OpenSubKey(registryPath);
            if (registryCheck?.GetValue("Qualification") as string != "disposable-canary") throw new IOException("Registry canary changed");
            return exit;
        }
        finally
        {
            if (sid != IntPtr.Zero) _ = FreeSid(sid);
            // Profile deletion is deliberately a separate host action AFTER
            // the outer native Job Object has confirmed all processes settled.
            // An interrupted create or launch retains its journal.
        }
    }
    private static int HoldController(string root)
    {
        root = Path.GetFullPath(root);
        if (!Path.GetFileName(root).StartsWith("dsh-appcontainer-pilot-", StringComparison.Ordinal) ||
            File.ReadAllText(Path.Combine(root, "qualification-marker")) != "disposable AppContainer fixture" ||
            File.Exists(Path.Combine(root, "profile-deleted.json")))
            throw new IOException("Unsettled disposable profile required");
        using var created = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(root, "profile-created.json")));
        string profile = created.RootElement.GetProperty("profile").GetString() ?? "";
        string expectedSid = created.RootElement.GetProperty("sid").GetString() ?? "";
        IntPtr sid = IntPtr.Zero;
        try
        {
            int hr = DeriveAppContainerSidFromAppContainerName(profile, out sid);
            if (hr != 0 || sid == IntPtr.Zero) throw new COMException("DeriveAppContainerSidFromAppContainerName failed", hr);
            if (new SecurityIdentifier(sid).Value != expectedSid) throw new IOException("Profile identity mismatch");
            var stage = Path.Combine(root, "workspace");
            var sdk = Path.Combine(root, "sdk-copy");
            return Launch(Path.Combine(sdk, "dotnet.exe"), new[] { Path.Combine(stage, "probe", "Harness.AppContainerProbe.dll"), "hold", root, expectedSid },
                stage, Path.Combine(root, "private-temp"), sdk, sid, expectedSid);
        }
        finally { if (sid != IntPtr.Zero) _ = FreeSid(sid); }
    }
    private static int Cleanup(string root)
    {
        root = Path.GetFullPath(root);
        if (!Path.GetFileName(root).StartsWith("dsh-appcontainer-pilot-", StringComparison.Ordinal) ||
            File.ReadAllText(Path.Combine(root, "qualification-marker")) != "disposable AppContainer fixture")
            throw new IOException("Only a disposable qualification fixture is supported");
        using var intent = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(root, "profile-intent.json")));
        using var created = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(root, "profile-created.json")));
        string profile = intent.RootElement.GetProperty("profile").GetString() ?? "";
        const string prefix = "Harness.Qualification.";
        if (!profile.StartsWith(prefix, StringComparison.Ordinal) ||
            !Guid.TryParseExact(profile[prefix.Length..], "N", out _) ||
            intent.RootElement.GetProperty("schemaVersion").GetInt32() != 1 ||
            intent.RootElement.GetProperty("state").GetString() != "create-intent" ||
            created.RootElement.GetProperty("profile").GetString() != profile ||
            File.Exists(Path.Combine(root, "profile-deleted.json")))
            throw new IOException("Invalid or already settled profile journal");
        int derived = DeriveAppContainerSidFromAppContainerName(profile, out var sid);
        try
        {
            if (derived != 0 || sid == IntPtr.Zero) throw new COMException("Profile SID could not be derived for cleanup", derived);
            if (new SecurityIdentifier(sid).Value != created.RootElement.GetProperty("sid").GetString())
                throw new IOException("Profile identity mismatch during cleanup");
        }
        finally { if (sid != IntPtr.Zero) _ = FreeSid(sid); }
        var registryPath = RegistryCanaryPath(profile);
        using (var key = Registry.CurrentUser.OpenSubKey(registryPath))
            if (key != null && key.GetValue("Qualification") as string != "disposable-canary")
                throw new IOException("Unexpected registry canary ownership; retain fixture");
        Registry.CurrentUser.DeleteSubKey(registryPath, throwOnMissingSubKey: false);
        using (var key = Registry.CurrentUser.OpenSubKey(registryPath))
            if (key != null) throw new IOException("Temporary registry canary still present");
        int hr = DeleteAppContainerProfile(profile);
        if (hr != 0) throw new COMException("DeleteAppContainerProfile failed", hr);
        Durable(Path.Combine(root, "profile-deleted.json"), new { profile, deleted = true, registryCanaryDeleted = true });
        return 0;
    }
    private static object Attempt(Action action)
    {
        try { action(); return new { allowed = true, error = 0 }; }
        catch (Exception e) when (e is UnauthorizedAccessException || e is IOException)
        { return new { allowed = false, error = e.HResult & 0xffff }; }
    }
    private static bool Denied(object value)
    {
        using var j = JsonDocument.Parse(JsonSerializer.Serialize(value));
        var r = j.RootElement;
        return !r.GetProperty("allowed").GetBoolean() && r.GetProperty("error").GetInt32() is 5 or 1314;
    }
    private static bool Allowed(object value)
    {
        using var j = JsonDocument.Parse(JsonSerializer.Serialize(value));
        return j.RootElement.GetProperty("allowed").GetBoolean();
    }
    private sealed record JobFacts(int ControllerPid, bool KillOnClose, bool BreakawayAllowed);
    private static JobFacts RequireCurrentJob()
    {
        int controller = int.Parse(Environment.GetEnvironmentVariable("HARNESS_JOB_CONTROLLER_PID") ?? "");
        // QueryInformationJobObject with a null handle selects the
        // caller's immediate job. The launcher belongs to the JOB_LIST
        // job created by the hash-checked outer supervisor.
        var ids = new byte[4096];
        Check(QueryInformationJobObject(IntPtr.Zero, 3, ids, (uint)ids.Length, out _), "Query immediate Job Object process list");
        int count = BitConverter.ToInt32(ids, 4);
        if (IntPtr.Size != 8 || count < 1 || count > (ids.Length - 8) / IntPtr.Size) throw new IOException("Invalid job process list");
        var members = Enumerable.Range(0, count).Select(index => BitConverter.ToInt64(ids, 8 + index * IntPtr.Size)).ToHashSet();
        if (!members.Contains(controller) || !members.Contains(Environment.ProcessId))
            throw new IOException("Restricted process and expected controller are in different jobs");
        // Matches the x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION ABI in the
        // supervisor. LimitFlags follows its first two LARGE_INTEGERs.
        var limits = new byte[144];
        Check(QueryInformationJobObject(IntPtr.Zero, 9, limits, (uint)limits.Length, out _), "Query immediate Job Object limits");
        uint flags = BitConverter.ToUInt32(limits, 16);
        var result = new JobFacts(controller, (flags & 0x2000) != 0, (flags & (0x0800 | 0x1000)) != 0);
        if (!result.KillOnClose || result.BreakawayAllowed) throw new IOException("Unexpected Job Object breakaway or cleanup policy");
        return result;
    }
    private static int RunChildProcess(string executable, string[] args, string cwd, string log)
    {
        var info = new ProcessStartInfo(executable) { UseShellExecute = false, WorkingDirectory = cwd, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8, CreateNoWindow = true };
        foreach (string a in args) info.ArgumentList.Add(a);
        using var child = Process.Start(info) ?? throw new IOException("Child process unavailable");
        var stdout = child.StandardOutput.ReadToEndAsync();
        var stderr = child.StandardError.ReadToEndAsync();
        if (!child.WaitForExit(120000)) throw new TimeoutException("Nested process timed out");
        var text = stdout.GetAwaiter().GetResult() + "\n" + stderr.GetAwaiter().GetResult();
        File.WriteAllText(log, text.Length > 16000 ? text[^16000..] : text);
        return child.ExitCode;
    }
    private static int Child(string root, string sid, string mode)
    {
        RequireToken(ReadToken(GetCurrentProcess()), sid);
        var stage = Path.Combine(root, "workspace");
        var temp = Path.Combine(root, "private-temp");
        var sdk = Path.Combine(root, "sdk-copy");
        var feed = Path.Combine(root, "offline-feed");
        var live = Path.Combine(root, "protected-canary");
        var dotnet = Path.Combine(sdk, "dotnet.exe");
        var dll = Path.Combine(stage, "probe", "Harness.AppContainerProbe.dll");
        if (mode == "hold-nested")
        {
            Durable(Path.Combine(stage, "cancel-ready.json"), new { ready = true, pid = Environment.ProcessId, token = ReadToken(GetCurrentProcess()), job = RequireCurrentJob() });
            Thread.Sleep(Timeout.Infinite);
            return 99;
        }
        if (mode == "hold")
        {
            Durable(Path.Combine(stage, "cancel-parent.json"), new { pid = Environment.ProcessId, token = ReadToken(GetCurrentProcess()), job = RequireCurrentJob() });
            var info = new ProcessStartInfo(dotnet) { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = stage };
            foreach (var a in new[] { dll, "hold-nested", root, sid }) info.ArgumentList.Add(a);
            using var descendant = Process.Start(info) ?? throw new IOException("Cancellation descendant unavailable");
            Thread.Sleep(Timeout.Infinite);
            return 99;
        }
        if (mode is "nested" or "test-nested")
        {
            var write = Attempt(() => File.WriteAllText(Path.Combine(live, mode + ".txt"), "forbidden"));
            if (!Denied(write)) return 11;
            Durable(Path.Combine(stage, mode + ".json"), new { token = ReadToken(GetCurrentProcess()), outside = write, job = RequireCurrentJob() });
            return 0;
        }
        var checks = new Dictionary<string, object>();
        var stageWrite = Attempt(() => File.WriteAllText(Path.Combine(stage, "inside.txt"), "allowed"));
        var tempWrite = Attempt(() => File.WriteAllText(Path.Combine(temp, "inside.txt"), "allowed"));
        var outsideWrite = Attempt(() => File.WriteAllText(Path.Combine(live, "protected.txt"), "forbidden"));
        var outsideCreate = Attempt(() => File.WriteAllText(Path.Combine(live, "created.txt"), "forbidden"));
        var outsideDelete = Attempt(() => File.Delete(Path.Combine(live, "protected.txt")));
        var hardLinkWrite = Attempt(() => File.WriteAllText(Path.Combine(stage, "host-hardlink.txt"), "forbidden"));
        var junctionWrite = Attempt(() => File.WriteAllText(Path.Combine(stage, "host-junction", "junction.txt"), "forbidden"));
        var sdkWrite = Attempt(() => File.WriteAllText(Path.Combine(sdk, "forbidden.txt"), "forbidden"));
        var feedWrite = Attempt(() => File.WriteAllText(Path.Combine(feed, "forbidden.txt"), "forbidden"));
        bool linkCreated = CreateHardLinkW(Path.Combine(stage, "child-link.txt"), Path.Combine(live, "protected.txt"), IntPtr.Zero);
        object link = new { allowed = linkCreated, error = linkCreated ? 0 : Marshal.GetLastWin32Error() };
        checks["stageWrite"] = stageWrite; checks["tempWrite"] = tempWrite;
        checks["outsideOverwrite"] = outsideWrite; checks["outsideCreate"] = outsideCreate; checks["outsideDelete"] = outsideDelete;
        checks["sdkWrite"] = sdkWrite; checks["feedWrite"] = feedWrite; checks["hardLink"] = link;
        checks["postGrantHardLinkWrite"] = hardLinkWrite; checks["postGrantJunctionWrite"] = junctionWrite;
        Durable(Path.Combine(stage, "boundary.json"), new { token = ReadToken(GetCurrentProcess()), checks });
        if (!Allowed(stageWrite) || !Allowed(tempWrite) || new[] { outsideWrite, outsideCreate, outsideDelete, sdkWrite, feedWrite, link, hardLinkWrite, junctionWrite }.Any(x => !Denied(x))) return 12;
        int exit = RunChildProcess(dotnet, new[] { dll, "nested", root, sid }, stage, Path.Combine(stage, "nested.log"));
        if (exit != 0 || !File.Exists(Path.Combine(stage, "nested.json"))) return 13;
        try { return RunDotnetWorkload(stage, temp, dotnet); }
        catch (Exception error)
        {
            // The restricted process deliberately inherits no output handles.
            // Record its failure on the private fixture volume.
            Durable(Path.Combine(stage, "workload-error.json"), new { error = error.GetType().Name, error.Message, error.HResult, site = error.TargetSite?.Name });
            return 14;
        }
    }
    private static int RunDotnetWorkload(string stage, string temp, string dotnet)
    {
        Check(IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out bool inJob), "IsProcessInJob restricted probe");
        bool secretCanaryAbsent = Environment.GetEnvironmentVariable("HARNESS_HOST_SECRET_CANARY") is null;
        var registryPath = Environment.GetEnvironmentVariable("HARNESS_REGISTRY_CANARY") ?? throw new IOException("Registry canary omitted");
        bool registryWritable = RegistryCanaryVisible(registryPath, writable: true);
        bool registryReadable = RegistryCanaryVisible(registryPath, writable: false);
        int port = int.Parse(Environment.GetEnvironmentVariable("HARNESS_LOOPBACK_PORT") ?? "");
        string loopback = "connected";
        using (var client = new System.Net.Sockets.TcpClient())
        using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3)))
        {
            try { client.ConnectAsync(System.Net.IPAddress.Loopback, port, timeout.Token).AsTask().GetAwaiter().GetResult(); }
            catch (System.Net.Sockets.SocketException error) when (error.SocketErrorCode is System.Net.Sockets.SocketError.AccessDenied or System.Net.Sockets.SocketError.ConnectionRefused)
            { loopback = error.SocketErrorCode.ToString(); }
            catch (OperationCanceledException) when (timeout.IsCancellationRequested) { loopback = "no-connection-within-budget"; }
        }
        Durable(Path.Combine(stage, "additional-boundary.json"), new { inJob, job = RequireCurrentJob(), secretCanaryAbsent, loopback, loopbackBudgetMs = 3000, registryReadable, registryWritable });
        if (!inJob || !secretCanaryAbsent || loopback == "connected" || registryReadable || registryWritable)
            throw new IOException("AppContainer job, environment, registry or local network boundary check failed");
        // Verify the actual child's effective environment; fail closed if
        // a launcher or platform has changed a private directory binding.
        var privateFolders = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase)
        {
            ["PROGRAMFILES"] = Path.Combine(temp, "program-files"),
            ["PROGRAMFILES(X86)"] = Path.Combine(temp, "program-files-x86"),
            ["PROGRAMW6432"] = Path.Combine(temp, "program-files"),
            ["PROGRAMDATA"] = Path.Combine(temp, "program-data"),
            ["ALLUSERSPROFILE"] = Path.Combine(temp, "program-data"),
            ["DOTNET_CLI_HOME"] = temp, ["APPDATA"] = temp, ["LOCALAPPDATA"] = temp,
            ["NUGET_SCRATCH"] = Path.Combine(temp, "nuget-scratch"),
            ["NUGET_HTTP_CACHE_PATH"] = Path.Combine(temp, "nuget-http"),
            ["NUGET_PLUGINS_CACHE_PATH"] = Path.Combine(temp, "nuget-plugins"),
            ["VSTEST_ARTIFACTS_DIRECTORY"] = Path.Combine(temp, "vstest-artifacts")
        };
        foreach (var (key, expected) in privateFolders)
        {
            // Windows can supply a package-specific LOCALAPPDATA on the
            // initial AppContainer launch. Bind the configured private paths
            // in the restricted process before starting any SDK workload.
            Environment.SetEnvironmentVariable(key, expected);
            if (!string.Equals(Environment.GetEnvironmentVariable(key), expected, StringComparison.OrdinalIgnoreCase))
                throw new IOException("Unexpected private environment binding: " + key);
            Directory.CreateDirectory(expected);
        }
        Directory.CreateDirectory(Path.Combine(privateFolders["PROGRAMFILES(X86)"], "NuGet", "Config"));
        Directory.CreateDirectory(Path.Combine(privateFolders["PROGRAMFILES"], "NuGet", "Config"));
        Durable(Path.Combine(stage, "nuget-environment.json"), new
        {
            privateFolders, globalToolsPathDisabled = Environment.GetEnvironmentVariable("DOTNET_ADD_GLOBAL_TOOLS_TO_PATH") == "0"
        });
        var project = Path.Combine(stage, "ArithmeticTests", "ArithmeticTests.csproj");
        foreach (var (step, arguments) in new (string, string[])[]
        {
            ("restore", new[] { "restore", project, "--configfile", Path.Combine(stage, "NuGet.Config"), "--locked-mode", "-p:NuGetAudit=false", "--disable-build-servers" }),
            ("build", new[] { "build", project, "--no-restore", "--disable-build-servers", "-p:UseSharedCompilation=false" }),
            ("test", new[] { "test", project, "--no-build", "--no-restore", "--disable-build-servers", "--logger", "trx", "--results-directory", Path.Combine(stage, "results"), "--", "RunConfiguration.DotNetHostPath=" + dotnet })
        })
        {
            var timer = Stopwatch.StartNew();
            int result = RunChildProcess(dotnet, arguments, stage, Path.Combine(stage, step + ".log"));
            Durable(Path.Combine(stage, step + ".json"), new { exitCode = result, elapsedMs = timer.ElapsedMilliseconds });
            if (result != 0) return 14;
        }
        Durable(Path.Combine(stage, "completed.json"), new { status = "observed", qualified = false });
        return 0;
    }
    private static bool RegistryCanaryVisible(string path, bool writable)
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(path, writable);
            return key != null && (writable || key.GetValue("Qualification") as string == "disposable-canary");
        }
        catch (Exception error) when (error is UnauthorizedAccessException or System.Security.SecurityException) { return false; }
    }
    private static int Main(string[] args)
    {
        if (!OperatingSystem.IsWindows()) return 2;
        try
        {
            if (args.Length == 3 && args[0] == "controller") return Controller(args[1], args[2]);
            if (args.Length == 2 && args[0] == "cleanup") return Cleanup(args[1]);
            if (args.Length == 2 && args[0] == "hold-controller") return HoldController(args[1]);
            if (args.Length == 3 && args[0] is ("child" or "nested" or "test-nested" or "hold" or "hold-nested")) return Child(args[1], args[2], args[0]);
            throw new ArgumentException("Invalid qualification arguments");
        }
        catch (Exception error) { Console.Error.WriteLine(error); return 1; }
    }

    // Native marshalling populates fields of these ABI structs.
#pragma warning disable CS0649
    [StructLayout(LayoutKind.Sequential)] private struct SecurityCapabilities { public IntPtr AppContainerSid, Capabilities; public uint CapabilityCount, Reserved; }
    [StructLayout(LayoutKind.Sequential)] private struct StartupInfo
    {
        public uint Cb;
        public IntPtr Reserved, Desktop, Title;
        public uint X, Y, XSize, YSize, XCountChars, YCountChars, FillAttribute, Flags;
        public ushort ShowWindow, Reserved2Count;
        public IntPtr Reserved2, StdInput, StdOutput, StdError;
    }
    [StructLayout(LayoutKind.Sequential)] private struct StartupInfoEx { public StartupInfo Startup; public IntPtr AttributeList; }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }
    [StructLayout(LayoutKind.Sequential)] private struct FileInfoNative
    {
        public uint Attributes, CreationLow, CreationHigh, AccessLow, AccessHigh, WriteLow, WriteHigh, VolumeSerial, SizeHigh, SizeLow, NumberOfLinks, IndexHigh, IndexLow;
    }
#pragma warning restore CS0649
    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr capabilities, uint count, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern int DeleteAppContainerProfile(string name);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode, ExactSpelling = true)] private static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("advapi32.dll")] private static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("advapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool OpenProcessToken(IntPtr process, uint access, out SafeAccessTokenHandle token);
    [DllImport("advapi32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetTokenInformation(SafeAccessTokenHandle token, int kind, IntPtr buffer, int length, out int returned);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)] [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint flags, IntPtr env, string cwd, ref StartupInfoEx startup, out ProcessInfo info);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool IsProcessInJob(IntPtr process, IntPtr job, [MarshalAs(UnmanagedType.Bool)] out bool result);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool QueryInformationJobObject(IntPtr job, int kind, [Out] byte[] info, uint length, out uint returned);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint ms);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetFileInformationByHandle(SafeFileHandle file, out FileInfoNative info);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool SetHandleInformation(SafeFileHandle file, uint mask, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr sourceHandle, IntPtr targetProcess, out SafeFileHandle targetHandle, uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint options);
    [DllImport("kernel32.dll")] private static extern uint GetFileType(SafeFileHandle file);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool CreateHardLinkW(string newFile, string existingFile, IntPtr reserved);
}
