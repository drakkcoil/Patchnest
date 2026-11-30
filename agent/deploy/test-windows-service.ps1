[CmdletBinding()]
param([Parameter(Mandatory)][string]$BinaryPath)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$serviceName = 'PatchnestAgent'
$legacyTaskName = 'Patchnest Agent'
$dataDir = Join-Path $env:ProgramData 'Patchnest Agent'
$binDir = Join-Path $dataDir 'bin'
$configPath = Join-Path $dataDir 'config.json'
$statePath = Join-Path $dataDir 'state.json'
$installedBinary = Join-Path $binDir 'patchnest-agent.exe'
$installScript = Join-Path $PSScriptRoot 'install-windows.ps1'
$uninstallScript = Join-Path $PSScriptRoot 'uninstall-windows.ps1'
$versionSyncTaskName = 'Patchnest Agent version sync'
$uninstallRegistry = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\Patchnest Agent'
$createdUninstallEntry = $false
$badBinary = Join-Path $env:TEMP 'patchnest-agent-invalid.exe'
$broadConfigPath = Join-Path $env:TEMP ("patchnest-broad-scope-$([guid]::NewGuid().ToString('N')).json")

function Assert-InstallerScopeParser {
    $tokens = $null
    $parseErrors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($installScript, [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count) { throw "The Windows installer has a syntax error: $($parseErrors -join '; ')" }
    $functionAst = $ast.Find({ param($node)
        $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Parse-Networks'
    }, $true)
    if (-not $functionAst) { throw 'The installer network parser was not found.' }
    . ([scriptblock]::Create($functionAst.Extent.Text))
    $parsed = @(Parse-Networks '10.1.0.0/16, 172.16.5.0-172.16.5.255, 192.168.5.90')
    if ($parsed.Count -ne 3 -or $parsed[1] -ne '172.16.5.0-172.16.5.255') {
        throw "The installer did not accept mixed CIDR, inclusive range, and host scope: $($parsed -join ', ')"
    }
    foreach ($entry in @('10.1.5.50-10.1.5.10', '10.1.5.10-10.1.5.999',
            '10.1.5.10-', '10.1.0.0/33', '192.168.5.999')) {
        $rejected = $false
        try { Parse-Networks $entry | Out-Null } catch { $rejected = $true }
        if (-not $rejected) { throw "The installer accepted invalid network scope: $entry" }
    }
}

function Get-RecoveryConfiguration {
    $actions = (& sc.exe qfailure $serviceName) -join "`n"
    if ($LASTEXITCODE -ne 0 -or $actions -notmatch '(?s)RESTART.*90000') {
        throw "The service does not have a 90-second restart action: $actions"
    }
    $flag = (& sc.exe qfailureflag $serviceName) -join "`n"
    if ($LASTEXITCODE -ne 0 -or $flag -notmatch ':\s*(?:TRUE|1)\b') {
        throw "The service does not have failure actions enabled for non-crash exits: $flag"
    }
    return @{ Actions = $actions; Flag = $flag }
}

function Write-PermissionDiagnostics {
    Write-Host 'SMOKE DIAGNOSTIC: current security groups'
    & whoami.exe /groups
    foreach ($path in @($dataDir, $binDir, $installedBinary, $configPath,
            "$configPath.install-backup", $statePath)) {
        if (Test-Path -LiteralPath $path) {
            Write-Host "SMOKE DIAGNOSTIC: ACL for $path"
            & icacls.exe $path
        }
    }
}

if (Get-Service -Name $serviceName -ErrorAction SilentlyContinue) {
    throw "The Windows smoke test requires a runner without a '$serviceName' service."
}

$stage = 'prepare configuration'
$smokeError = $null
$cleanupError = $null
try {
    Write-Host "SMOKE: $stage"
    Assert-InstallerScopeParser
    New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    # Existing registration keeps this test independent of an external API.
    [IO.File]::WriteAllText($configPath, (@{
        server_url = 'https://patchtest.invalid'
        name = 'Windows CI agent'
        networks = @('127.0.0.1/32')
        scan_interval = '1h'
        state_file = $statePath
        allow_remote_updates = $false
    } | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))

    $stage = 'reject keeping an incomplete first installation'
    Write-Host "SMOKE: $stage"
    $incompleteRejected = $false
    try {
        & $installScript -BinaryPath $BinaryPath -ServerUrl 'https://patchnest.invalid' -KeepExisting -NoPrompt
    } catch {
        $incompleteRejected = $_.Exception.Message -like '*No completed agent enrollment was found*'
    }
    if (-not $incompleteRejected) { throw 'The installer reused an incomplete installation without registration state.' }
    $retryConfig = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    $retryConfig.server_url = 'https://127.0.0.1:1'
    [IO.File]::WriteAllText($configPath, ($retryConfig | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
    [IO.File]::WriteAllText($statePath, '{"agentId":"ci-agent","token":"ci-token"}', [Text.UTF8Encoding]::new($false))

    $stage = 'validate bounded broad scope without scanning'
    Write-Host "SMOKE: $stage"
    $broadConfig = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    $broadConfig.networks = @('10.1.0.0/16', '172.16.5.0-172.16.5.255', '192.168.5.90')
    $broadConfig | Add-Member -NotePropertyName max_hosts -NotePropertyValue 512
    [IO.File]::WriteAllText($broadConfigPath, ($broadConfig | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
    & $BinaryPath -config $broadConfigPath -check-config
    if ($LASTEXITCODE -ne 0) { throw 'The agent rejected mixed broad CIDR, inclusive range, and host scope.' }

    # A harmless task with the old name verifies that upgrades remove it.
    $stage = 'register legacy scheduled task'
    Write-Host "SMOKE: $stage"
    $action = New-ScheduledTaskAction -Execute $env:ComSpec -Argument '/c exit 0'
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\LOCAL SERVICE' -LogonType ServiceAccount
    Register-ScheduledTask -TaskName $legacyTaskName -Action $action -Trigger $trigger -Principal $principal -Force | Out-Null

    $stage = 'install Windows service'
    Write-Host "SMOKE: $stage"
    & $installScript -BinaryPath $BinaryPath -KeepExisting -NoPrompt

    $stage = 'verify service registration and task migration'
    Write-Host "SMOKE: $stage"
    if (Get-ScheduledTask -TaskName $legacyTaskName -ErrorAction SilentlyContinue) {
        throw 'The installer left the legacy scheduled task registered.'
    }
    $service = Get-CimInstance -ClassName Win32_Service -Filter "Name = '$serviceName'"
    if (-not $service) { throw 'The installer did not register the Windows service.' }
    $expectedPath = '"{0}" -config "{1}"' -f $installedBinary, $configPath
    if ($service.PathName -ine $expectedPath) {
        throw "Unexpected service ImagePath: $($service.PathName)"
    }
    if ($service.StartName -ine 'NT AUTHORITY\LocalService') {
        throw "Unexpected service account: $($service.StartName)"
    }
    if ($service.StartMode -ne 'Auto') { throw "Unexpected service startup mode: $($service.StartMode)" }
    foreach ($path in @($installedBinary, $statePath)) {
        if (-not (Get-Acl -LiteralPath $path).Access.Count) {
            throw "The installer left '$path' without file access rules."
        }
    }
    if ((Get-Service -Name $serviceName).Status -ne 'Running') { throw 'The installed service is not running.' }
    $recovery = Get-RecoveryConfiguration

    # A managed update restarts the service with a new executable. The Local
    # Service agent must get its version into Installed apps through the task.
    $stage = 'sync Installed apps version after a service restart'
    Write-Host "SMOKE: $stage"
    $syncTask = Get-ScheduledTask -TaskName $versionSyncTaskName -ErrorAction SilentlyContinue
    if (-not $syncTask -or $syncTask.Principal.UserId -notin @('SYSTEM', 'NT AUTHORITY\SYSTEM')) {
        throw 'The installer did not register the SYSTEM version sync task.'
    }
    $expectedVersion = ((& $installedBinary -version) -replace '^patchnest-agent ', '').Trim()
    if (Test-Path -LiteralPath $uninstallRegistry) { throw 'The runner already has a Patchnest Agent Installed apps entry.' }
    New-Item -Path $uninstallRegistry -Force | Out-Null
    $createdUninstallEntry = $true
    New-ItemProperty -LiteralPath $uninstallRegistry -Name DisplayVersion -Value '0.0.1' -PropertyType String -Force | Out-Null
    Restart-Service -Name $serviceName -ErrorAction Stop
    $syncedVersion = ''
    for ($attempt = 0; $attempt -lt 120 -and $syncedVersion -ne $expectedVersion; $attempt++) {
        Start-Sleep -Milliseconds 500
        $syncedVersion = (Get-ItemProperty -LiteralPath $uninstallRegistry).DisplayVersion
    }
    if ($syncedVersion -ne $expectedVersion) {
        $taskInfo = Get-ScheduledTaskInfo -TaskName $versionSyncTaskName
        $versionFile = Join-Path $dataDir 'agent-version.txt'
        $reported = if (Test-Path -LiteralPath $versionFile) { Get-Content -LiteralPath $versionFile -Raw } else { 'missing' }
        throw ("Installed apps shows '$syncedVersion' instead of agent $expectedVersion. Version file: $reported. " +
            "Task last result: $($taskInfo.LastTaskResult), last run: $($taskInfo.LastRunTime).")
    }

    $stage = 'stop and restart Windows service'
    Write-Host "SMOKE: $stage"
    Stop-Service -Name $serviceName -ErrorAction Stop
    (Get-Service -Name $serviceName).WaitForStatus([ServiceProcess.ServiceControllerStatus]::Stopped, [TimeSpan]::FromSeconds(30))
    Start-Service -Name $serviceName -ErrorAction Stop
    (Get-Service -Name $serviceName).WaitForStatus([ServiceProcess.ServiceControllerStatus]::Running, [TimeSpan]::FromSeconds(30))

    $stage = 'apply an explicit server URL while keeping other settings'
    Write-Host "SMOKE: $stage"
    $originalConfigHash = (Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash
    $originalStateHash = (Get-FileHash -LiteralPath $statePath -Algorithm SHA256).Hash
    $env:PATCHNEST_BOOTSTRAP_KEY = 'ci-retry-key'
    $retryError = ''
    try {
        & $installScript -BinaryPath $BinaryPath -ServerUrl 'https://127.0.0.1:2' -KeepExisting -NoPrompt
    } catch { $retryError = $_.Exception.Message }
    finally { Remove-Item Env:PATCHNEST_BOOTSTRAP_KEY -ErrorAction SilentlyContinue }
    if ($retryError -notlike '*https://127.0.0.1:2*') {
        throw "The installer did not attempt the newly entered server URL: $retryError"
    }
    if ((Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash -ne $originalConfigHash -or
        (Get-FileHash -LiteralPath $statePath -Algorithm SHA256).Hash -ne $originalStateHash) {
        throw 'The installer did not restore registration and configuration after the failed server switch.'
    }
    if ((Get-Service -Name $serviceName).Status -ne 'Running') {
        throw 'The installer did not restart the previous service after the failed server switch.'
    }

    $stage = 'apply an explicit certificate while keeping other settings'
    Write-Host "SMOKE: $stage"
    $missingCertificate = Join-Path $env:TEMP "patchnest-missing-$([guid]::NewGuid().ToString('N')).pem"
    $certificateRejected = $false
    try {
        & $installScript -BinaryPath $BinaryPath -CACertFile $missingCertificate -KeepExisting -NoPrompt
    } catch { $certificateRejected = $_.Exception.Message -like '*CA certificate file not found*' }
    if (-not $certificateRejected) { throw 'The installer ignored the newly selected certificate.' }

    # A failed upgrade must restore the previous executable and running service.
    $stage = 'attempt invalid binary upgrade'
    Write-Host "SMOKE: $stage"
    $originalHash = (Get-FileHash -LiteralPath $installedBinary -Algorithm SHA256).Hash
    $originalConfigHash = (Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash
    [IO.File]::WriteAllText($badBinary, 'not a Windows executable')
    $upgradeFailed = $false
    try {
        & $installScript -BinaryPath $badBinary -ServerUrl 'https://127.0.0.1:1' `
            -NetworksCsv '10.1.0.0/16,172.16.5.0-172.16.5.255,192.168.5.90' `
            -MaxHosts 512 -Name 'Changed during failed upgrade' -ScanInterval '1h' `
            -Updates disabled -Reconfigure -NoPrompt
    }
    catch { $upgradeFailed = $true }
    if (-not $upgradeFailed) { throw 'The installer accepted an invalid upgrade executable.' }

    $stage = 'verify failed upgrade rollback'
    Write-Host "SMOKE: $stage"
    if ((Get-FileHash -LiteralPath $installedBinary -Algorithm SHA256).Hash -ne $originalHash) {
        throw 'The installer did not restore the original executable after a failed upgrade.'
    }
    if ((Get-FileHash -LiteralPath $configPath -Algorithm SHA256).Hash -ne $originalConfigHash) {
        throw 'The installer did not restore the original configuration after a failed upgrade.'
    }
    $restored = Get-CimInstance -ClassName Win32_Service -Filter "Name = '$serviceName'"
    if ($restored.PathName -ine $expectedPath -or
        $restored.StartName -ine $service.StartName -or
        $restored.StartMode -ne $service.StartMode) {
        throw 'The installer changed the existing service configuration during a failed upgrade.'
    }
    $restoredRecovery = Get-RecoveryConfiguration
    if ($restoredRecovery.Actions -ne $recovery.Actions -or $restoredRecovery.Flag -ne $recovery.Flag) {
        throw 'The installer changed the existing service recovery settings during a failed upgrade.'
    }
    if ((Get-Service -Name $serviceName).Status -ne 'Running') {
        throw 'The installer did not restart the previous service after a failed upgrade.'
    }
    Write-Host 'SMOKE: all Windows service checks passed'
} catch {
    $smokeError = $_
    Write-Host "SMOKE FAILED at '$stage': $($_.Exception.Message)"
    if ($_.ScriptStackTrace) { Write-Host $_.ScriptStackTrace }
    try { Write-PermissionDiagnostics }
    catch { Write-Host "SMOKE DIAGNOSTIC FAILED: $($_.Exception.Message)" }
} finally {
    Write-Host 'SMOKE: uninstall and clean up'
    try { & $uninstallScript -PurgeData }
    catch {
        $cleanupError = $_
        Write-Host "SMOKE CLEANUP FAILED: $($_.Exception.Message)"
        if ($_.ScriptStackTrace) { Write-Host $_.ScriptStackTrace }
    }
    if (-not $cleanupError -and (Get-ScheduledTask -TaskName $versionSyncTaskName -ErrorAction SilentlyContinue)) {
        $cleanupError = 'The uninstaller left the version sync task registered.'
        Write-Host "SMOKE CLEANUP FAILED: $cleanupError"
    }
    try {
        if ($createdUninstallEntry) { Remove-Item -LiteralPath $uninstallRegistry -Recurse -Force -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $badBinary -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $broadConfigPath -Force -ErrorAction SilentlyContinue
        $installDir = Join-Path $env:ProgramFiles 'Patchnest Agent'
        if (Test-Path -LiteralPath $installDir) { Remove-Item -LiteralPath $installDir -Recurse -Force -ErrorAction Stop }
    } catch {
        if (-not $cleanupError) { $cleanupError = $_ }
        Write-Host "SMOKE INSTALLER DIRECTORY CLEANUP FAILED: $($_.Exception.Message)"
    }
}
if ($smokeError) { throw $smokeError }
if ($cleanupError) { throw $cleanupError }
