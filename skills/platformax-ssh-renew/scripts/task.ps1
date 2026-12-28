[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Install','Remove','Info','Tick')][string]$Mode,
    [Parameter(Mandatory)][string]$DataDir,
    [Parameter(Mandatory)][string]$NodePath
)
$ErrorActionPreference = 'Stop'
$who = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'PlatforMAX-SSH-Renew-' + $who.User.Value
$owner = 'PlatforMAX SSH Renew | ' + $PSScriptRoot + ' | ' + $DataDir
$marker = Join-Path $DataDir 'enabled'
$env:PLATFORMAX_HOME = $DataDir
if (Test-Path -LiteralPath $DataDir -PathType Container) { $env:TMP = $env:TEMP = $DataDir }
function Find-RenewalTask {
    Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
}
function Remove-RenewalTask {
    $task = Find-RenewalTask
    if ($task -and $task.Description -eq $owner) {
        Unregister-ScheduledTask -InputObject $task -Confirm:$false
    }
}
if ($Mode -eq 'Remove') {
    Remove-RenewalTask
    exit 0
}
if ($Mode -eq 'Info') {
    $task = Find-RenewalTask
    if (-not $task) { Write-Output 'No scheduled task'; exit 0 }
    if ($task.Description -ne $owner) { Write-Output 'Different installation'; exit 0 }
    $info = Get-ScheduledTaskInfo -InputObject $task
    Write-Output "Task $($task.State) / last result $($info.LastTaskResult) / next $($info.NextRunTime)"
    exit 0
}
if ($Mode -eq 'Tick') {
    $rc = 0
    if (Test-Path -LiteralPath $marker) {
        & $NodePath (Join-Path $PSScriptRoot 'cli.cjs') tick
        $rc = $LASTEXITCODE
    }
    if (-not (Test-Path -LiteralPath $marker)) { Remove-RenewalTask }
    exit $rc
}

if (Find-RenewalTask) { throw 'A task already exists. Stop it in its original installation first.' }
$power = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$options = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -File "' + $PSCommandPath +
    '" -Mode Tick -DataDir "' + $DataDir + '" -NodePath "' + $NodePath + '"'
$minute = New-TimeSpan -Minutes 1
$timer = New-ScheduledTaskTrigger -Once -At ((Get-Date).Add($minute)) -RepetitionInterval $minute
$logon = New-ScheduledTaskTrigger -AtLogOn -User $who.Name
$user = New-ScheduledTaskPrincipal -UserId $who.Name -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 8)
$action = New-ScheduledTaskAction -Execute $power -Argument $options -WorkingDirectory $PSScriptRoot
Register-ScheduledTask -TaskPath '\' -TaskName $name -Description $owner -Principal $user -Trigger @($timer,$logon) -Settings $settings -Action $action | Out-Null
$task = Find-RenewalTask
if (-not $task -or $task.Description -ne $owner) { throw 'Unable to verify scheduled task.' }
