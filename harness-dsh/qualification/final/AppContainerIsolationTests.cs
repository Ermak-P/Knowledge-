// Copied into the disposable xUnit project by FINAL-04.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
using Xunit;

public class AppContainerIsolationTests
{
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenProcessToken(IntPtr process, uint access, out SafeAccessTokenHandle token);
    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool IsProcessInJob(IntPtr process, IntPtr job, [MarshalAs(UnmanagedType.Bool)] out bool inJob);
    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetTokenInformation(SafeAccessTokenHandle token, int kind, IntPtr buffer, int size, out int returned);

    private static IntPtr Read(SafeAccessTokenHandle token, int kind)
    {
        Assert.False(GetTokenInformation(token, kind, IntPtr.Zero, 0, out int size));
        Assert.Equal(122, Marshal.GetLastWin32Error());
        Assert.InRange(size, 4, 65536);
        IntPtr buffer = Marshal.AllocHGlobal(size);
        try
        {
            Assert.True(GetTokenInformation(token, kind, buffer, size, out _));
            return buffer;
        }
        catch { Marshal.FreeHGlobal(buffer); throw; }
    }
    [Fact]
    public async Task TestHostAndItsChildRemainInSameAppContainer()
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException();
        string root = Environment.GetEnvironmentVariable("HARNESS_APPCONTAINER_ROOT") ?? throw new InvalidOperationException("Missing fixture root");
        string expectedSid = Environment.GetEnvironmentVariable("HARNESS_APPCONTAINER_SID") ?? throw new InvalidOperationException("Missing expected SID");
        Assert.True(IsProcessInJob(GetCurrentProcess(), IntPtr.Zero, out bool inJob) && inJob);
        Assert.True(OpenProcessToken(GetCurrentProcess(), 0x8, out var token));
        using (token)
        {
            IntPtr app = IntPtr.Zero, sid = IntPtr.Zero, caps = IntPtr.Zero;
            try
            {
                app = Read(token, 29);
                Assert.NotEqual(0, Marshal.ReadInt32(app));
                sid = Read(token, 31);
                Assert.Equal(expectedSid, new SecurityIdentifier(Marshal.ReadIntPtr(sid)).Value);
                caps = Read(token, 30);
                Assert.Equal(0, Marshal.ReadInt32(caps));
            }
            finally
            {
                if (app != IntPtr.Zero) Marshal.FreeHGlobal(app);
                if (sid != IntPtr.Zero) Marshal.FreeHGlobal(sid);
                if (caps != IntPtr.Zero) Marshal.FreeHGlobal(caps);
            }
        }
        string workspace = Path.Combine(root, "workspace");
        var error = Record.Exception(() => File.WriteAllText(Path.Combine(root, "protected-canary", "from-test.txt"), "forbidden"));
        Assert.NotNull(error);
        Assert.True(error is UnauthorizedAccessException || (error is IOException && (error.HResult & 0xffff) == 5), error.ToString());
        string dotnet = Path.Combine(root, "sdk-copy", "dotnet.exe");
        Assert.True(string.Equals(dotnet, Environment.ProcessPath, StringComparison.OrdinalIgnoreCase), "Testhost must use the explicitly selected private dotnet.exe");
        string privateRuntime = Path.Combine(root, "sdk-copy", "shared", "Microsoft.NETCore.App") + Path.DirectorySeparatorChar;
        Assert.StartsWith(privateRuntime, RuntimeEnvironment.GetRuntimeDirectory(), StringComparison.OrdinalIgnoreCase);
        var info = new ProcessStartInfo(dotnet) { UseShellExecute = false, WorkingDirectory = workspace, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true };
        foreach (string arg in new[] { Path.Combine(workspace, "probe", "Harness.AppContainerProbe.dll"), "test-nested", root, expectedSid }) info.ArgumentList.Add(arg);
        using var child = Process.Start(info) ?? throw new IOException("Test child unavailable");
        var stdout = child.StandardOutput.ReadToEndAsync();
        var stderr = child.StandardError.ReadToEndAsync();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        await child.WaitForExitAsync(timeout.Token);
        Assert.True(child.ExitCode == 0, await stdout + await stderr);
        Assert.True(File.Exists(Path.Combine(workspace, "test-nested.json")));
        File.WriteAllText(Path.Combine(workspace, "testhost-proved.txt"), expectedSid);
    }
}
