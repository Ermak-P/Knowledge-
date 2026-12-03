[CmdletBinding()]
param(
    [string]$OutputParent = $env:TEMP,
    [string]$NUnitCache,
    [ValidatePattern('^[A-Za-z0-9._-]{1,128}$')][string]$ArchiveRevision,
    [ValidatePattern('^\d+\.\d+\.\d+$')][string]$FsCheckVersion,
    [string]$StrykerExe
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Systematic TDD native Windows qualification requires Windows x64.'
}

$harness = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$parent = (Resolve-Path -LiteralPath $OutputParent).Path
$name = 'DSH-Systematic-' + [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') + '-' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
$output = (New-Item -ItemType Directory -Path (Join-Path $parent $name)).FullName
$zip = Join-Path $parent ($name + '.zip')
$evidenceDirectory = Join-Path $output 'evidence'
$archiveDirectory = Join-Path $output 'archive'
$null = New-Item -ItemType Directory -Path $archiveDirectory
$results = [Collections.Generic.List[object]]::new()
$savedEnvironment = @{}
$cleanupUnconfirmed = $false
$oldLocation = Get-Location

function Add-Result($Name, $Status, $Detail, $ElapsedMs = 0, $ExitCode = $null) {
    $results.Add([ordered]@{ name = $Name; status = $Status; detail = $Detail; elapsedMs = $ElapsedMs; exitCode = $ExitCode })
}

function Set-RunVariable($Name, $Value) {
    if (-not $savedEnvironment.ContainsKey($Name)) {
        $savedEnvironment[$Name] = [Environment]::GetEnvironmentVariable($Name, 'Process')
    }
    if ($null -eq $Value) { Remove-Item -LiteralPath "Env:$Name" -ErrorAction SilentlyContinue }
    else { Set-Item -LiteralPath "Env:$Name" -Value $Value }
}

function Get-Sha256([string]$Path) {
    $algorithm = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = [IO.File]::OpenRead($Path)
        try { [BitConverter]::ToString($algorithm.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
        finally { $stream.Dispose() }
    }
    finally { $algorithm.Dispose() }
}

function Get-SourceFiles([string]$Directory) {
    foreach ($entry in Get-ChildItem -LiteralPath $Directory -Force) {
        if ($entry.Name -in 'bin', 'obj', 'TestResults', '.idea' -or $entry.Extension -in '.log', '.trx', '.binlog') { continue }
        if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw ('Source manifest cannot hash a redirected path: ' + $entry.FullName)
        }
        if ($entry.PSIsContainer) { Get-SourceFiles $entry.FullName }
        else { $entry.FullName }
    }
}

function Get-SourceIdentity([switch]$Recheck) {
    $gitRoot = @($harness, (Split-Path -Parent $harness)) | Where-Object { Test-Path -LiteralPath (Join-Path $_ '.git') } | Select-Object -First 1
    if ($gitRoot) {
        $git = Get-Command git.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1 -ExpandProperty Source
        $tracked = & $git -C $harness ls-files -- scripts/qualify-systematic-windows.ps1
        if ($LASTEXITCODE -ne 0) { throw 'Could not verify that the qualification driver belongs to the Git checkout.' }
        if (-not $tracked) {
            if ($gitRoot -eq $harness) { throw 'The qualification driver is untracked in this Git checkout.' }
            $gitRoot = $null
        }
    }
    if ($gitRoot) {
        if ($ArchiveRevision) { throw '-ArchiveRevision is only supported for extracted source archives.' }
        $revision = & $git -C $gitRoot rev-parse --verify HEAD
        if ($LASTEXITCODE -ne 0 -or $revision -notmatch '^(?:[a-f0-9]{40}|[a-f0-9]{64})$') { throw 'Could not verify the checked-out Git revision.' }
        $state = @(& $git -C $gitRoot status --porcelain --untracked-files=normal)
        if ($LASTEXITCODE -ne 0) { throw 'Could not determine checkout state.' }
        return @{ sourceMode = 'git'; gitRevision = $revision; workingTree = if ($state.Count -eq 0) { 'clean' } else { 'dirty' } }
    }
    $files = @('package.json', 'package-lock.json', '.npmrc', 'overlay.example.yml', 'README.md', 'INSTALL-WINDOWS.md') | ForEach-Object { Join-Path $harness $_ }
    foreach ($directory in @('src', 'scripts', 'tests', 'fixtures', 'qualification', 'tools', 'vendor')) {
        $directoryPath = Join-Path $harness $directory
        $directoryItem = Get-Item -LiteralPath $directoryPath -Force
        if (-not $directoryItem.PSIsContainer -or ($directoryItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw ('Source manifest requires an ordinary directory: ' + $directory)
        }
        $files += @(Get-SourceFiles $directoryPath)
    }
    $manifest = if ($Recheck) { Join-Path $output 'source-recheck.sha256' } else { Join-Path $archiveDirectory 'SOURCE-SHA256SUMS' }
    [string[]]$rows = @($files | ForEach-Object {
        $file = Get-Item -LiteralPath $_ -Force
        if ($file.PSIsContainer -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Invalid source manifest file.' }
        $relative = $file.FullName.Substring($harness.Length + 1).Replace('\', '/')
        (Get-Sha256 $file.FullName) + ' *' + $relative
    })
    [Array]::Sort($rows, [StringComparer]::Ordinal)
    [IO.File]::WriteAllText($manifest, (($rows -join "`n") + "`n"), [Text.UTF8Encoding]::new($false))
    $digest = Get-Sha256 $manifest
    return @{ sourceMode = 'archive'; archiveRevision = 'sha256:' + $digest; archiveLabel = $ArchiveRevision }
}

function Invoke-Suite($Name, [string[]]$Arguments, [bool]$Optional = $false, [string]$RequiredDiagnostic, [int]$MinimumDiagnostics = 1, [int]$MaximumSkips = -1) {
    if ($script:cleanupUnconfirmed) {
        Add-Result $Name 'NOT RUN' 'Earlier native process or fixture cleanup is unconfirmed.'
        return
    }
    $log = Join-Path $output ($Name + '.log')
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $exitCode = $null
    $ErrorActionPreference = 'Continue'
    $PSNativeCommandUseErrorActionPreference = $false
    try {
        & $npm @Arguments 2>&1 | ForEach-Object { [string]$_ } | Set-Content -LiteralPath $log -Encoding UTF8
        $exitCode = $LASTEXITCODE
    }
    catch {
        $_ | Out-String | Add-Content -LiteralPath $log -Encoding UTF8
    }
    finally {
        $ErrorActionPreference = 'Stop'
    }
    $timer.Stop()
    if (-not (Test-Path -LiteralPath $log -PathType Leaf)) { New-Item -ItemType File -Path $log | Out-Null }
    $skipSummary = @(Select-String -LiteralPath $log -Pattern '^# skipped ([0-9]+)\s*$')
    if (Select-String -LiteralPath $log -Pattern 'cleanup\s+(is\s+)?unconfirmed|cleanup\s+uncertain|retained fixture and profile journal' -Quiet) {
        $script:cleanupUnconfirmed = $true
        Add-Result $Name 'BLOCKED' 'Investigate the retained job or fixture before running additional native qualification.' $timer.ElapsedMilliseconds $exitCode
    }
    elseif ($exitCode -ne 0) {
        $missingPackages = $Optional -and (Select-String -LiteralPath $log -Pattern 'Missing local NUnit qualification package|\bNU110[12]\b' -Quiet)
        $status = if ($missingPackages) { 'OPTIONAL SKIPPED' } else { 'FAIL' }
        Add-Result $Name $status ('Command failed. See ' + [IO.Path]::GetFileName($log)) $timer.ElapsedMilliseconds $exitCode
    }
    elseif ($Arguments[0] -eq 'run' -and -not (Select-String -LiteralPath $log -Pattern '^# pass [1-9][0-9]*\s*$' -Quiet)) {
        Add-Result $Name 'FAIL' 'The suite reported no passing tests.' $timer.ElapsedMilliseconds $exitCode
    }
    elseif ($MaximumSkips -ge 0 -and ($skipSummary.Count -ne 1 -or [int]$skipSummary[0].Matches[0].Groups[1].Value -gt $MaximumSkips)) {
        Add-Result $Name 'FAIL' 'The suite skipped required tests or omitted its skip summary.' $timer.ElapsedMilliseconds $exitCode
    }
    elseif ($RequiredDiagnostic -and @(Select-String -LiteralPath $log -SimpleMatch $RequiredDiagnostic).Count -lt $MinimumDiagnostics) {
        Add-Result $Name 'FAIL' 'The suite did not report the required native fixture result.' $timer.ElapsedMilliseconds $exitCode
    }
    else {
        Add-Result $Name 'PASS' ('See test counts and any platform skips in ' + [IO.Path]::GetFileName($log)) $timer.ElapsedMilliseconds $exitCode
    }
}

try {
    Set-Location -LiteralPath $harness
    $npm = Get-Command npm.cmd -CommandType Application | Select-Object -First 1 -ExpandProperty Source
    $node = Get-Command node.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
    $dotnet = Get-Command dotnet.exe -CommandType Application | Select-Object -First 1 -ExpandProperty Source
    $source = Get-SourceIdentity
    $system = [ordered]@{
        source = $source
        node = (& $node --version)
        sdk = (& $dotnet --version)
        powershell = $PSVersionTable.PSVersion.ToString()
        os = [Environment]::OSVersion.VersionString
        startedUtc = [DateTime]::UtcNow.ToString('o')
    }
    $system | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'environment.json') -Encoding UTF8
    if ($source.workingTree -eq 'dirty') { throw 'Use a clean checkout so the evidence is attributable to the reported commit.' }

    Set-RunVariable 'DOTNET_CLI_TELEMETRY_OPTOUT' '1'
    Set-RunVariable 'DOTNET_NOLOGO' '1'
    Set-RunVariable 'DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE' 'true'
    Set-RunVariable 'NuGetAudit' 'false'
    Set-RunVariable 'npm_config_offline' 'true'
    # A qualification driver can itself be launched by node:test. Newer Node
    # inherits this worker marker through npm and suppresses nested test runs.
    Set-RunVariable 'NODE_TEST_CONTEXT' $null
    Set-RunVariable 'NODE_OPTIONS' '--test-reporter=tap'
    foreach ($variable in @('DSH_SYSTEMATIC_FRAMEWORK', 'DSH_SYSTEMATIC_PUBLISH', 'DSH_QUALIFICATION_EVIDENCE', 'DSH_FSCHECK_NUNIT_VERSION', 'DSH_STRYKER_EXE', 'DSH_LOCAL_PROPOSAL_MODEL')) {
        Set-RunVariable $variable $null
    }
    New-Item -ItemType Directory -Path $evidenceDirectory | Out-Null
    Set-RunVariable 'DSH_QUALIFICATION_EVIDENCE' $evidenceDirectory
    $requiredPackages = @('fast-xml-parser', 'c8', '@deepseek-ai/dsh-agent-loop-testkit')
    $missingPackages = @($requiredPackages | Where-Object { -not (Test-Path -LiteralPath "node_modules/$_/package.json" -PathType Leaf) })
    if ($missingPackages.Count -gt 0) {
        Set-RunVariable 'npm_config_cache' (Join-Path $output 'npm-cache')
        Invoke-Suite 'npm-ci-offline' @('ci', '--include=dev', '--offline', '--no-audit', '--no-fund')
        if ($results[$results.Count - 1].status -ne 'PASS') { throw 'Offline npm install failed.' }
    }

    Invoke-Suite 'appcontainer-isolation' @('run', 'test:appcontainer-isolation') $false '"status":"pilot-passed"' 1 0
    Set-RunVariable 'DSH_DOTNET_ACCEPTANCE' '1'
    foreach ($target in @('test', 'test:unit', 'test:native', 'test:library', 'test:acceptance', 'test:systematic-tdd', 'test:final-unit', 'test:compiler-provenance', 'test:native-publication-recovery', 'test:windows-qualification-driver', 'test:coverage', 'test:coverage:critical', 'test:coverage:critical:per-file', 'test:coverage:systematic-critical', 'test:coverage:publication')) {
        # The Knowledge MCP integration and real local model smoke are optional offline.
        $skipBudget = if ($target -eq 'test:native') { 2 } else { 0 }
        Invoke-Suite ($target.Replace(':', '-')) @('run', $target) -MaximumSkips $skipBudget
    }
    Invoke-Suite 'systematic-native-xunit' @('run', 'test:systematic-native') $false 'synthetic native replay; no live publication' 6 0

    if ([string]::IsNullOrWhiteSpace($NUnitCache)) {
        $NUnitCache = if ($env:NUGET_PACKAGES) { $env:NUGET_PACKAGES } else { Join-Path $env:USERPROFILE '.nuget/packages' }
    }
    if ($cleanupUnconfirmed) {
        Add-Result 'systematic-native-nunit-publication' 'NOT RUN' 'Earlier native cleanup is unconfirmed.'
    }
    elseif (-not (Test-Path -LiteralPath $NUnitCache -PathType Container)) {
        Add-Result 'systematic-native-nunit-publication' 'BLOCKED' 'Local NUnit package cache is unavailable.'
    }
    else {
        Set-RunVariable 'DSH_NUNIT_PACKAGE_CACHE' (Resolve-Path -LiteralPath $NUnitCache).Path
        Set-RunVariable 'DSH_SYSTEMATIC_FRAMEWORK' 'nunit'
        Set-RunVariable 'DSH_SYSTEMATIC_PUBLISH' '1'
        Invoke-Suite 'systematic-native-nunit-publication' @('run', 'test:systematic-native') $false 'synthetic native replay and atomic fixture publication' 6 0
    }

    Set-RunVariable 'DSH_SYSTEMATIC_PUBLISH' $null
    if (-not $FsCheckVersion) {
        Add-Result 'fscheck' 'OPTIONAL SKIPPED' 'No exact local FsCheck.NUnit version was selected.'
    }
    elseif ($env:DSH_SYSTEMATIC_FRAMEWORK -ne 'nunit') {
        Add-Result 'fscheck' 'OPTIONAL SKIPPED' 'The NUnit cache is unavailable.'
    }
    else {
        Set-RunVariable 'DSH_FSCHECK_NUNIT_VERSION' $FsCheckVersion
        Invoke-Suite 'fscheck' @('run', 'test:systematic-native') $true
        Set-RunVariable 'DSH_FSCHECK_NUNIT_VERSION' $null
        if ($results[$results.Count - 1].status -eq 'PASS' -and -not (Select-String -LiteralPath (Join-Path $output 'fscheck.log') -Pattern 'property pass and known mutant rejected' -Quiet)) {
            $results[$results.Count - 1].status = 'FAIL'
            $results[$results.Count - 1].detail = 'The selected package produced no verified property result.'
        }
    }

    Set-RunVariable 'DSH_SYSTEMATIC_FRAMEWORK' $null
    if (-not $StrykerExe -or -not (Test-Path -LiteralPath $StrykerExe -PathType Leaf)) {
        Add-Result 'stryker' 'OPTIONAL SKIPPED' 'No installed dotnet-stryker executable was selected.'
    }
    else {
        Set-RunVariable 'DSH_STRYKER_EXE' (Resolve-Path -LiteralPath $StrykerExe).Path
        Invoke-Suite 'stryker' @('run', 'test:systematic-native') $true
        if ($results[$results.Count - 1].status -eq 'PASS' -and -not (Select-String -LiteralPath (Join-Path $output 'stryker.log') -SimpleMatch '"advisoryOnly":true' -Quiet)) {
            $results[$results.Count - 1].status = 'FAIL'
            $results[$results.Count - 1].detail = 'The installed tool did not produce a verified scoped mutation report.'
        }
    }
    $after = Get-SourceIdentity -Recheck
    if ($after.sourceMode -ne $source.sourceMode -or $after.gitRevision -ne $source.gitRevision -or
        $after.workingTree -ne $source.workingTree -or $after.archiveRevision -ne $source.archiveRevision) {
        throw 'Qualification source identity changed during the run.'
    }
}
catch {
    Add-Result 'qualification-driver' 'BLOCKED' $_.Exception.Message
}
finally {
    Set-Location -LiteralPath $oldLocation.Path
    foreach ($variable in $savedEnvironment.Keys) {
        Set-RunVariable $variable $savedEnvironment[$variable]
    }
    ConvertTo-Json -Depth 5 -InputObject ($results.ToArray()) | Set-Content -LiteralPath (Join-Path $output 'results.json') -Encoding UTF8
    $environmentFile = Join-Path $output 'environment.json'
    if (Test-Path -LiteralPath $environmentFile -PathType Leaf) {
        Copy-Item -LiteralPath $environmentFile -Destination $archiveDirectory
    }
    $archiveResults = @($results | ForEach-Object {
        [ordered]@{ name = $_.name; status = $_.status; elapsedMs = $_.elapsedMs; exitCode = $_.exitCode }
    })
    ConvertTo-Json -Depth 5 -InputObject $archiveResults | Set-Content -LiteralPath (Join-Path $archiveDirectory 'results.json') -Encoding UTF8
    foreach ($log in Get-ChildItem -LiteralPath $output -Filter '*.log' -File) {
        # Export only TAP counters and result numbers. Full diagnostic text can contain environment or paths.
        [string[]]$safe = @(Get-Content -LiteralPath $log.FullName | Where-Object { $_ -match '^(?:TAP version \d+|(?:not )?ok \d+|1\.\.\d+|# (?:tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) [\d.]+)\s*$' -or $_ -match '^(?:not )?ok \d+ - ' } | ForEach-Object { $_ -replace '^((?:not )?ok \d+) - .*$', '$1' })
        [IO.File]::WriteAllLines((Join-Path $archiveDirectory $log.Name), $safe)
    }
    $trxDirectory = Join-Path $archiveDirectory 'trx'
    if (Test-Path -LiteralPath $evidenceDirectory -PathType Container) {
        $index = 0
        foreach ($file in Get-ChildItem -LiteralPath $evidenceDirectory -Filter 'result-*.trx' -File -Recurse | Sort-Object FullName) {
            if ($file.Name -notmatch '^result-\d{3}\.trx$' -or $file.Length -gt 4MB -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
            if ($index -eq 0) { New-Item -ItemType Directory -Path $trxDirectory | Out-Null }
            $index++
            Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $trxDirectory ('{0:D4}.trx' -f $index))
        }
        $index = 0
        foreach ($file in Get-ChildItem -LiteralPath $evidenceDirectory -Filter '*-receipt.json' -File -Recurse | Sort-Object FullName) {
            if ($file.Name -notin 'appcontainer-receipt.json', 'publication-receipt.json' -or $file.Length -gt 64KB -or ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
            $index++
            Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $archiveDirectory ('{0:D4}-{1}' -f $index, $file.Name))
        }
    }
    $files = @(Get-ChildItem -LiteralPath $archiveDirectory -File -Recurse | Sort-Object FullName)
    $files | ForEach-Object {
        $relative = $_.FullName.Substring($archiveDirectory.Length + 1).Replace('\', '/')
        (Get-Sha256 $_.FullName) + ' *' + $relative
    } | Set-Content -LiteralPath (Join-Path $archiveDirectory 'SHA256SUMS') -Encoding ASCII
    if ($PSVersionTable.PSEdition -eq 'Desktop') { Add-Type -AssemblyName System.IO.Compression.FileSystem }
    [IO.Compression.ZipFile]::CreateFromDirectory($archiveDirectory, $zip)
    Write-Output $zip
}

if (@($results | Where-Object { $_.status -in 'FAIL', 'BLOCKED', 'NOT RUN' }).Count -gt 0) { exit 1 }
