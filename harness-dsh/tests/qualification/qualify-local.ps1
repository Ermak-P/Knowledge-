[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [ValidateSet('Environment', 'Prepare', 'Validate', 'Fingerprint', 'Analyze', 'Compare', 'Archive')]
    [string]$Action,
    [string]$Path,
    [string]$Baseline,
    [string]$Current,
    [string]$Destination,
    [ValidateSet('Calculator', 'Orders')][string]$Scenario = 'Calculator',
    [string]$AppProject,
    [string[]]$TestProject,
    [ValidateRange(1, 1000)][int]$Iterations = 5,
    [ValidateSet('auto', 'legacy', 'native', 'combined', 'parallel', 'directory')][string]$Strategy = 'auto',
    [string]$DshVersion
)

$ErrorActionPreference = 'Stop'
$harness = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$utf8 = [Text.UTF8Encoding]::new($false)

function Require-Text([string]$Value, [string]$Name) {
    if ([string]::IsNullOrWhiteSpace($Value)) { throw "Specify -$Name for $Action." }
}

function Invoke-Checked([string]$Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Executable exited with code $LASTEXITCODE." }
}

function Write-Report([string]$Json) {
    if ($Destination) {
        [IO.File]::WriteAllText([IO.Path]::GetFullPath($Destination), $Json + "`n", $utf8)
    }
    $Json
}

function Is-InTree([string]$Root, [string]$Candidate) {
    $prefix = $Root.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    return $Candidate.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) -or
        $Candidate.Equals($Root, [StringComparison]::OrdinalIgnoreCase)
}

switch ($Action) {
    'Environment' {
        $os = Get-CimInstance Win32_OperatingSystem
        $revision = & git -C $harness rev-parse HEAD 2>$null
        $report = [ordered]@{
            utc = [DateTime]::UtcNow.ToString('o')
            windows = $os.Caption
            windowsBuild = $os.BuildNumber
            processArchitecture = [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString()
            powershell = $PSVersionTable.PSVersion.ToString()
            git = (& git --version | Out-String).Trim()
            node = (& node --version | Out-String).Trim()
            npm = (& npm --version | Out-String).Trim()
            dotnet = (& dotnet --info | Out-String).Trim()
            harnessRevision = $revision
            deployedDsh = $DshVersion
        }
        Write-Report ($report | ConvertTo-Json -Depth 4)
    }
    'Prepare' {
        Require-Text $Path 'Path'
        $parent = (Resolve-Path -LiteralPath $Path).Path
        $name = $Scenario + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
        $out = [IO.Directory]::CreateDirectory((Join-Path $parent $name)).FullName
        $workspace = [IO.Directory]::CreateDirectory((Join-Path $out 'workspace')).FullName
        $evidence = [IO.Directory]::CreateDirectory((Join-Path $out 'evidence')).FullName
        [IO.File]::WriteAllText((Join-Path $workspace '.gitignore'), "**/bin/`n**/obj/`n**/TestResults/`n", $utf8)
        $feed = [Security.SecurityElement]::Escape((Join-Path $harness 'vendor/nuget'))
        $nuget = '<?xml version="1.0" encoding="utf-8"?><configuration><packageSources><clear/><add key="Harness offline" value="' + $feed + '"/></packageSources><config><add key="auditMode" value="direct"/></config></configuration>'
        [IO.File]::WriteAllText((Join-Path $workspace 'NuGet.Config'), $nuget, $utf8)
        Invoke-Checked 'git' @('-C', $workspace, 'init', '-q', '-b', 'main')
        Invoke-Checked 'git' @('-C', $workspace, 'add', '--', '.gitignore', 'NuGet.Config')
        Invoke-Checked 'git' @('-C', $workspace, '-c', 'user.name=Harness Qualification', '-c', 'user.email=qualification@example.invalid', 'commit', '-qm', 'Disposable offline workspace')
        $escapeYaml = { param($Value) $Value.Replace('\', '/').Replace("'", "''") }
        $overlay = (Get-Content -Raw -LiteralPath (Join-Path $harness 'overlay.example.yml')).Replace('C:/LLM/Plugins/Harness-DSH/', ((& $escapeYaml $harness) + '/')).Replace('C:/Temp/DSH-Smoke', (& $escapeYaml $workspace)).Replace('fingerprintMetrics: false', 'fingerprintMetrics: true').Replace("# checkEvidenceDirectory: 'C:/Temp/DSH-Evidence'", ("checkEvidenceDirectory: '" + (& $escapeYaml $evidence) + "'"))
        $overlayPath = Join-Path $out 'overlay.yml'
        [IO.File]::WriteAllText($overlayPath, $overlay, $utf8)
        $assignment = Join-Path $out 'assignment.md'
        Copy-Item -LiteralPath (Join-Path $harness ("tests/qualification/local/$Scenario.md")) -Destination $assignment
        [ordered]@{workspace=$workspace; evidence=$evidence; overlay=$overlayPath; assignment=$assignment} | ConvertTo-Json
    }
    'Validate' {
        Require-Text $Path 'Path'
        Require-Text $Destination 'Destination'
        Require-Text $AppProject 'AppProject'
        if (!$TestProject) { throw 'Supply one or more -TestProject paths.' }
        Invoke-Checked 'node' (@((Join-Path $PSScriptRoot 'validate-local-scenario.mjs'), $Scenario, $Path, $Destination, $AppProject) + $TestProject)
    }
    'Fingerprint' {
        Require-Text $Path 'Path'
        $repo = (Resolve-Path -LiteralPath $Path).Path
        $top = & git -C $repo rev-parse --show-toplevel
        if ($LASTEXITCODE -ne 0) { throw 'Fingerprint requires an existing Git repository.' }
        if ($Destination) {
            $parent = (Resolve-Path -LiteralPath (Split-Path -Parent ([IO.Path]::GetFullPath($Destination)))).Path
            if ((Test-Path -LiteralPath $Destination) -or (Is-InTree ([IO.Path]::GetFullPath($top)) $parent)) {
                throw 'Choose a new fingerprint report outside the measured repository.'
            }
        }
        $report = & node (Join-Path $harness 'tests/benchmarks/benchmark-fingerprint.mjs') $repo $Iterations 60000 $Strategy
        $result = $LASTEXITCODE
        Write-Report ($report -join "`n")
        if ($result -ne 0) { throw "Fingerprint benchmark exited with code $result." }
    }
    { $_ -in 'Analyze', 'Compare' } {
        if ($Action -eq 'Analyze') {
            Require-Text $Path 'Path'
            $inputs = @((Resolve-Path -LiteralPath $Path).Path)
        } else {
            Require-Text $Baseline 'Baseline'
            Require-Text $Current 'Current'
            $inputs = @((Resolve-Path -LiteralPath $Baseline).Path, (Resolve-Path -LiteralPath $Current).Path)
        }
        $report = & node (Join-Path $harness 'tools/diagnostics/compare-dsh-sessions.mjs') @inputs
        if ($LASTEXITCODE -ne 0) { throw 'DSH archive analysis failed.' }
        Write-Report ($report -join "`n")
    }
    'Archive' {
        Require-Text $Path 'Path'
        Require-Text $Destination 'Destination'
        $directory = (Resolve-Path -LiteralPath $Path).Path
        $zip = [IO.Path]::GetFullPath($Destination)
        if (Is-InTree $directory $zip) { throw 'Set the ZIP destination outside the diagnostics directory.' }
        $redirects = @(Get-ChildItem -LiteralPath $directory -Recurse -Force | Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint })
        if ($redirects.Count) { throw 'Diagnostics contain redirected paths. Archive ordinary files only.' }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::CreateFromDirectory($directory, $zip)
        Get-Item -LiteralPath $zip | Select-Object FullName, Length
    }
}
