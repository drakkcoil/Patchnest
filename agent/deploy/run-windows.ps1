[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$AgentBinary,
    [Parameter(Mandatory = $true)][string]$ConfigPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$binaryDir = Split-Path -Parent $AgentBinary
$dataDir = Split-Path -Parent $ConfigPath
$markerPath = Join-Path $binaryDir '.updating'
$resultPath = Join-Path $dataDir 'update-result.json'
$env:PATCHNEST_INSTALL_TYPE = 'windows-task'

function Wait-ForUpdate {
    if (-not (Test-Path -LiteralPath $markerPath)) { return }
    for ($attempt = 0; $attempt -lt 360; $attempt++) {
        if (-not (Test-Path -LiteralPath $markerPath)) { return }
        Start-Sleep -Milliseconds 250
    }
    # A crashed updater must not leave the task unable to restart. Its helper
    # has a shorter deadline, so a remaining marker after 90 seconds is stale.
    $result = @{ state = 'failed'; version = ''; error = 'Windows update helper timed out' }
    $temporary = "$resultPath.tmp"
    [IO.File]::WriteAllText($temporary, ($result | ConvertTo-Json -Compress), [Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporary -Destination $resultPath -Force
    Remove-Item -LiteralPath $markerPath -Force -ErrorAction SilentlyContinue
}

while ($true) {
    Wait-ForUpdate
    # The helper clears the marker just before it exits. Give Windows a moment
    # to release its image handle before removing old helper copies.
    Start-Sleep -Seconds 1
    Get-ChildItem -LiteralPath $binaryDir -Filter '.patchnest-helper-*.exe' -ErrorAction SilentlyContinue |
        Remove-Item -Force -ErrorAction SilentlyContinue
    if (-not (Test-Path -LiteralPath $AgentBinary)) {
        Start-Sleep -Seconds 10
        continue
    }
    try {
        & $AgentBinary -config $ConfigPath
        $exitCode = $LASTEXITCODE
    } catch {
        $exitCode = 1
    }
    # The updater leaves this marker until the old binary is replaced or
    # rolled back. The task stays alive while its child exits and restarts.
    if (Test-Path -LiteralPath $markerPath) {
        Wait-ForUpdate
        continue
    }
    if ($exitCode -ne 0) { Start-Sleep -Seconds 10 }
    else { Start-Sleep -Seconds 2 }
}
