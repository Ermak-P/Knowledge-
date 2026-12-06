param([string]$ReleaseDirectory = (Join-Path $env:TEMP ('harness-universal-' + [Guid]::NewGuid().ToString('N'))))
$ErrorActionPreference = 'Stop'
Push-Location (Split-Path $PSScriptRoot -Parent)
try {
    $steps = @(
        @('ci','--offline','--no-audit','--no-fund'),
        @('run','test:universal'),
        @('run','test:universal:boundaries'),
        @('run','test:universal:parity'),
        @('test'),
        @('run','test:mutation:safety'),
        @('run','test:native'),
        @('run','test:library'),
        @('run','test:systematic-native'),
        @('run','test:acceptance'),
        @('run','release:core','--',$ReleaseDirectory),
        @('run','release:opencode','--',$ReleaseDirectory)
    )
    foreach ($step in $steps) {
        Write-Host ('=== npm ' + ($step -join ' '))
        & npm.cmd @step
        if ($LASTEXITCODE -ne 0) { throw ('Qualification failed: npm ' + ($step -join ' ') + '; exit=' + $LASTEXITCODE) }
    }
    Write-Host 'Automated suite passed. Live DSH/OpenCode Calculator, cancellation, UI and IPM evidence are still required.'
} finally { Pop-Location }
