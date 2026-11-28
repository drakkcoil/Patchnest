[CmdletBinding()]
param([switch]$PurgeData)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run the uninstaller as an administrator.'
}

$taskName = 'Patchnest Agent'
$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($task) {
    Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    for ($attempt = 0; $attempt -lt 40; $attempt++) {
        if ((Get-ScheduledTask -TaskName $taskName).State -ne 'Running') { break }
        Start-Sleep -Milliseconds 250
    }
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

$dataDir = Join-Path $env:ProgramData 'Patchnest Agent'
$installBinary = Join-Path $dataDir 'bin\patchnest-agent.exe'
Get-CimInstance Win32_Process -Filter "Name = 'patchnest-agent.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -eq $installBinary } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop }
if ($PurgeData) {
    if (Test-Path -LiteralPath $dataDir) { Remove-Item -LiteralPath $dataDir -Recurse -Force }
} else {
    $binDir = Join-Path $dataDir 'bin'
    if (Test-Path -LiteralPath $binDir) { Remove-Item -LiteralPath $binDir -Recurse -Force }
}
