[CmdletBinding()]
param([Parameter(Mandatory)][string]$InstallerPath)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$installer = (Resolve-Path -LiteralPath $InstallerPath).Path
$serviceName = 'PatchnestAgent'
$dataDir = Join-Path $env:ProgramData 'Patchnest Agent'
$configPath = Join-Path $dataDir 'config.json'
$statePath = Join-Path $dataDir 'state.json'
$installDir = Join-Path $env:ProgramFiles 'Patchnest Agent'
$uninstallRegistry = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent'
$uninstallScript = Join-Path $PSScriptRoot 'uninstall-windows.ps1'

function Invoke-SilentSetup {
    $process = Start-Process -FilePath $installer -ArgumentList '/S' -PassThru
    try {
        if (-not $process.WaitForExit(120000)) {
            $process.Kill()
            $process.WaitForExit()
            throw 'Silent Windows setup did not exit within two minutes.'
        }
        return $process.ExitCode
    } finally {
        $process.Dispose()
    }
}

if ((Get-Service -Name $serviceName -ErrorAction SilentlyContinue) -or
    (Test-Path -LiteralPath $configPath) -or
    (Test-Path -LiteralPath $statePath) -or
    (Test-Path -LiteralPath $uninstallRegistry)) {
    throw 'Silent installer smoke requires a clean Windows runner.'
}

$smokeError = $null
$cleanupError = $null
try {
    Write-Host 'SMOKE: silent first install refuses missing enrollment settings'
    $exitCode = Invoke-SilentSetup
    if ($exitCode -eq 0 -or (Get-Service -Name $serviceName -ErrorAction SilentlyContinue)) {
        throw "Silent first install unexpectedly succeeded (exit code $exitCode)."
    }

    Write-Host 'SMOKE: silent upgrade keeps an enrolled configuration'
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
    $config = @{
        server_url = 'https://127.0.0.1:1'
        name = 'Windows installer CI agent'
        networks = @('127.0.0.1/32')
        scan_interval = '1h'
        state_file = $statePath
        allow_remote_updates = $false
    }
    [IO.File]::WriteAllText($configPath, ($config | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText($statePath, '{"agentId":"ci-agent","token":"ci-token"}', [Text.UTF8Encoding]::new($false))
    $exitCode = Invoke-SilentSetup
    if ($exitCode -ne 0) { throw "Silent upgrade exited with code $exitCode after installing the service." }
    $service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
    if (-not $service -or $service.Status -ne 'Running') { throw 'Silent upgrade did not leave the Windows service running.' }
    if (-not (Test-Path -LiteralPath $uninstallRegistry)) {
        throw 'Silent upgrade did not write the uninstall registry entry; NSIS may have aborted after the service started.'
    }
    if (-not (Test-Path -LiteralPath (Join-Path $installDir 'Uninstall.exe'))) {
        throw 'Silent upgrade did not finish writing the uninstaller.'
    }
    Write-Host 'SMOKE: silent installer completed successfully'
} catch {
    $smokeError = $_
} finally {
    try { & $uninstallScript -PurgeData }
    catch { $cleanupError = $_ }
    try {
        if (Test-Path -LiteralPath $installDir) { Remove-Item -LiteralPath $installDir -Recurse -Force }
        if (Test-Path -LiteralPath $uninstallRegistry) { Remove-Item -LiteralPath $uninstallRegistry -Recurse -Force }
    } catch { if (-not $cleanupError) { $cleanupError = $_ } }
}
if ($smokeError) { throw $smokeError }
if ($cleanupError) { throw $cleanupError }
