# Native single-file replacement for qualified repair candidates.
# Caller owns workspace lock, scope validation, persistent intent and receipt
# invalidation. No automatic rollback; preserve backup on all uncertain states.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Target,
    [Parameter(Mandatory=$true)][string]$Replacement,
    [Parameter(Mandatory=$true)][string]$Backup,
    [Parameter(Mandatory=$true)][string]$ExpectedHash,
    [Parameter(Mandatory=$true)][string]$CandidateHash
)
$ErrorActionPreference = 'Stop'
function Get-StreamHash([System.IO.Stream]$Stream) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $Stream.Position = 0; return ([BitConverter]::ToString($sha.ComputeHash($Stream))).Replace('-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
}
function Get-FileHashHex([string]$Path) {
    $stream = [System.IO.File]::Open($Path, 'Open', 'Read', 'Read')
    try { return Get-StreamHash $stream } finally { $stream.Dispose() }
}
if ($ExpectedHash -cnotmatch '^[a-f0-9]{64}$' -or $CandidateHash -cnotmatch '^[a-f0-9]{64}$' -or $ExpectedHash -ceq $CandidateHash) { throw 'Invalid expected/candidate hash' }
foreach ($p in @($Target, $Replacement, $Backup)) {
    if (-not [System.IO.Path]::IsPathRooted($p) -or [System.IO.Path]::GetFullPath($p) -cne $p) { throw 'Publication requires canonical absolute paths' }
}
if ([System.IO.File]::Exists($Backup) -or [System.IO.Directory]::Exists($Backup)) { throw 'Publication backup already exists' }
if ([System.IO.Path]::GetPathRoot($Target) -ine [System.IO.Path]::GetPathRoot($Replacement) -or [System.IO.Path]::GetPathRoot($Target) -ine [System.IO.Path]::GetPathRoot($Backup)) { throw 'Publication must remain on one volume' }
if ((Get-FileHashHex $Replacement) -cne $CandidateHash) { throw 'Replacement bytes changed' }
# Deny new writer handles while allowing the native ReplaceFile operation.
# A concurrent rename can still race; the native backup preserves the file
# actually replaced. Never claim success if it differs from expected bytes.
$share = [System.IO.FileShare]::Read -bor [System.IO.FileShare]::Delete
$source = [System.IO.File]::Open($Target, 'Open', 'Read', $share)
try {
    if ((Get-StreamHash $source) -cne $ExpectedHash) { throw 'Live test changed before native replacement' }
    [System.IO.File]::Replace($Replacement, $Target, $Backup, $false)
} finally { $source.Dispose() }
if ((Get-FileHashHex $Backup) -cne $ExpectedHash) { throw 'Concurrent file replacement detected; preserve actual backup and recover manually' }
if ((Get-FileHashHex $Target) -cne $CandidateHash) { throw 'Published test changed; preserve backup and recover manually' }
Write-Output 'HARNESS_REPLACED_AND_BACKED_UP'
