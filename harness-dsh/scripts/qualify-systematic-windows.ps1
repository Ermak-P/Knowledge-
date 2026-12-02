[CmdletBinding()]
param(
    [string]$OutputParent = $env:TEMP,
    [string]$NUnitCache,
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
    [Environment]::SetEnvironmentVariable($Name, $Value, 'Process')
}

function Invoke-Suite($Name, [string[]]$Arguments, [bool]$Optional = $false) {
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
    if (Select-String -LiteralPath $log -Pattern 'cleanup\s+(is\s+)?unconfirmed|cleanup\s+uncertain|retained fixture and profile journal' -Quiet) {
        $script:cleanupUnconfirmed = $true
        Add-Result $Name 'BLOCKED' 'Investigate the retained job or fixture before running additional native qualification.' $timer.ElapsedMilliseconds $exitCode
    }
    elseif ($exitCode -ne 0) {
        $missingPackages = $Optional -and (Select-String -LiteralPath $log -Pattern 'Missing local NUnit qualification package|\bNU110[12]\b' -Quiet)
        $status = if ($missingPackages) { 'OPTIONAL SKIPPED' } else { 'FAIL' }
        Add-Result $Name $status ('Command failed. See ' + [IO.Path]::GetFileName($log)) $timer.ElapsedMilliseconds $exitCode
    }
    else {
        Add-Result $Name 'PASS' ('See test counts and any platform skips in ' + [IO.Path]::GetFileName($log)) $timer.ElapsedMilliseconds $exitCode
    }
}

try {
    Set-Location -LiteralPath $harness
    $npm = (Get-Command npm.cmd -CommandType Application).Source
    $node = (Get-Command node.exe -CommandType Application).Source
    $dotnet = (Get-Command dotnet.exe -CommandType Application).Source
    $git = (Get-Command git.exe -CommandType Application).Source
    $revision = & $git rev-parse HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Could not identify the checked-out revision.' }
    $state = @(& $git status --porcelain --untracked-files=normal)
    if ($LASTEXITCODE -ne 0) { throw 'Could not determine checkout state.' }
    $system = [ordered]@{
        revision = $revision
        workingTree = if ($state.Count -eq 0) { 'clean' } else { 'dirty' }
        node = (& $node --version)
        sdk = (& $dotnet --version)
        powershell = $PSVersionTable.PSVersion.ToString()
        os = [Environment]::OSVersion.VersionString
        startedUtc = [DateTime]::UtcNow.ToString('o')
    }
    $system | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'environment.json') -Encoding UTF8
    if ($state.Count -ne 0) { throw 'Use a clean checkout so the evidence is attributable to the reported commit.' }

    Set-RunVariable 'DOTNET_CLI_TELEMETRY_OPTOUT' '1'
    Set-RunVariable 'DOTNET_NOLOGO' '1'
    Set-RunVariable 'DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE' 'true'
    Set-RunVariable 'NuGetAudit' 'false'
    Set-RunVariable 'npm_config_offline' 'true'
    foreach ($variable in @('DSH_SYSTEMATIC_FRAMEWORK', 'DSH_SYSTEMATIC_PUBLISH', 'DSH_QUALIFICATION_EVIDENCE', 'DSH_FSCHECK_NUNIT_VERSION', 'DSH_STRYKER_EXE')) {
        Set-RunVariable $variable $null
    }
    New-Item -ItemType Directory -Path $evidenceDirectory | Out-Null
    Set-RunVariable 'DSH_QUALIFICATION_EVIDENCE' $evidenceDirectory
    if (-not (Test-Path -LiteralPath 'node_modules/fast-xml-parser/package.json' -PathType Leaf)) {
        Set-RunVariable 'npm_config_cache' (Join-Path $output 'npm-cache')
        Invoke-Suite 'npm-ci-offline' @('ci', '--offline', '--no-audit', '--no-fund')
        if ($results[$results.Count - 1].status -ne 'PASS') { throw 'Offline npm install failed.' }
    }

    Invoke-Suite 'appcontainer-isolation' @('run', 'test:appcontainer-isolation')
    foreach ($target in @('test', 'test:unit', 'test:native', 'test:library', 'test:acceptance', 'test:systematic-tdd', 'test:systematic-native', 'test:final-unit', 'test:compiler-provenance', 'test:coverage', 'test:coverage:critical:per-file')) {
        Invoke-Suite ($target.Replace(':', '-')) @('run', $target)
    }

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
        Invoke-Suite 'systematic-native-nunit-publication' @('run', 'test:systematic-native')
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
}
catch {
    Add-Result 'qualification-driver' 'BLOCKED' $_.Exception.Message
}
finally {
    Set-Location -LiteralPath $oldLocation.Path
    foreach ($variable in $savedEnvironment.Keys) {
        [Environment]::SetEnvironmentVariable($variable, $savedEnvironment[$variable], 'Process')
    }
    ConvertTo-Json -Depth 5 -InputObject ($results.ToArray()) | Set-Content -LiteralPath (Join-Path $output 'results.json') -Encoding UTF8
    $files = @(Get-ChildItem -LiteralPath $output -File | Sort-Object Name)
    $evidence = if (Test-Path -LiteralPath $evidenceDirectory -PathType Container) { @(Get-ChildItem -LiteralPath $evidenceDirectory -File -Recurse) } else { @() }
    ($files + $evidence) | Sort-Object FullName | ForEach-Object {
        $relative = $_.FullName.Substring($output.Length + 1).Replace('\', '/')
        (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant() + ' *' + $relative
    } | Set-Content -LiteralPath (Join-Path $output 'SHA256SUMS') -Encoding ASCII
    $paths = @($files.FullName) + (Join-Path $output 'SHA256SUMS')
    if ($evidence.Count -gt 0) { $paths += $evidenceDirectory }
    Compress-Archive -LiteralPath $paths -DestinationPath $zip
    Write-Output $zip
}

if (@($results | Where-Object { $_.status -in 'FAIL', 'BLOCKED', 'NOT RUN' }).Count -gt 0) { exit 1 }
