<#
  One-time setup on the Tally cloud PC (run in Windows PowerShell):
    powershell -ExecutionPolicy Bypass -File C:\ExpertOneSync\Install-ExpertOneSync.ps1
  It saves sync-config.json, runs the sync once so you can see it work, and adds the Windows task
  "ExpertOne Tally Sync" that runs it every 30 minutes.
  To stop the sync:  schtasks /Delete /TN "ExpertOne Tally Sync" /F
#>
param(
  [string]$DropKey = '',
  [string]$DropUrl = 'https://ogvltuavclcgbxlyxkhs.supabase.co/functions/v1/tally-drop',
  [string]$TallyUrl = 'http://localhost:9000',
  [int]$FirstRunDays = 2
)
$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Script = Join-Path $Here 'ExpertOne-TallySync.ps1'
if (-not (Test-Path $Script)) { throw "ExpertOne-TallySync.ps1 must be in the same folder ($Here)." }
if (-not $DropKey) { $DropKey = Read-Host 'Paste the ExpertOne sync key' }
if ($DropKey.Trim().Length -lt 20) { throw 'The sync key looks wrong (too short).' }

@{ tallyUrl = $TallyUrl; dropUrl = $DropUrl; dropKey = $DropKey.Trim(); firstRunDays = $FirstRunDays; companies = @(); accountType = 'All Accounts' } |
  ConvertTo-Json | Set-Content -Path (Join-Path $Here 'sync-config.json') -Encoding UTF8
Write-Host 'Saved sync-config.json'

Write-Host 'Running the sync once now...'
& powershell -NoProfile -ExecutionPolicy Bypass -File $Script

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Script`"" -WorkingDirectory $Here
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 30) -RepetitionDuration (New-TimeSpan -Days 3650)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 25) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
Register-ScheduledTask -TaskName 'ExpertOne Tally Sync' -Action $action -Trigger $trigger -Settings $settings -Description 'Sends changed Tally vouchers and ledgers to ExpertOne every 30 minutes' -Force | Out-Null
Write-Host ''
Write-Host 'Done. Windows task "ExpertOne Tally Sync" runs every 30 minutes while you are signed in to this PC.'
Write-Host "What it did each time: $Here\sync.log"
