<#
.SYNOPSIS  Daily DevOS backup: database + encrypted configuration, verified, logged.
.EXAMPLE   powershell -ExecutionPolicy Bypass -File scripts\backup.ps1
.EXAMPLE   powershell -ExecutionPolicy Bypass -File scripts\backup.ps1 -Register    # schedule daily at 02:00
What it does:
  1. Database: node scripts\db\backup.mjs against MONGODB_URI from backend\.env
     (local or Atlas), into backups\devos-<time>.ejson.gz; keeps the newest 14.
  2. Verifies that file (scripts\db\verify-backup.mjs): complete, readable, counts match.
  3. Configuration: backend\.env, local-agent\.env and deploy\.env.prod (if present)
     encrypted with Windows DPAPI for the current Windows user into
     backups\config-<time>.dpapi; keeps the newest 14. The DPAPI key lives in your
     Windows profile, not in the backups folder: copying the backups alone does
     not reveal the secrets. Restore with: scripts\backup.ps1 -RestoreConfig <file>
  4. Log: .devos-data\logs\backup-<date>.log. Exit code 1 on any failure.
Keep a separate copy of ENCRYPTION_KEY (e.g. in a password manager): without it,
restored project secrets cannot be decrypted, and DPAPI copies only open on this
Windows account.
#>
param([switch]$Register, [string]$RestoreConfig, [int]$Keep = 14)
. (Join-Path $PSScriptRoot 'devos-common.ps1')
Add-Type -AssemblyName System.Security
$backupDir = Join-Path $Root 'backups'
New-Item -ItemType Directory -Force $backupDir | Out-Null

if ($Register) {
  $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`"" -WorkingDirectory $Root
  $trigger = New-ScheduledTaskTrigger -Daily -At 2:00am
  # StartWhenAvailable: if the PC was off or asleep at 02:00, run at the next opportunity.
  $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 1) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -WakeToRun
  Register-ScheduledTask -TaskName 'DevOS Daily Backup' -Description 'DevOS database + encrypted config backup (scripts\backup.ps1)' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
  $info = Get-ScheduledTask -TaskName 'DevOS Daily Backup' | Get-ScheduledTaskInfo
  Write-Step "scheduled 'DevOS Daily Backup' daily at 02:00 (next run $($info.NextRunTime)); runs while you are signed in" 'OK'
  exit 0
}

if ($RestoreConfig) {
  $bytes = [IO.File]::ReadAllBytes((Resolve-Path $RestoreConfig))
  $plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, 'CurrentUser')
  $out = Join-Path $Root ".devos-data\restored-config-$(Get-Date -Format yyyyMMdd-HHmmss).zip"
  [IO.File]::WriteAllBytes($out, $plain)
  Write-Step "decrypted to $out (unzip and copy the .env files back yourself; nothing was overwritten)" 'OK'
  exit 0
}

$stamp = Get-Date -Format 'yyyy-MM-dd'
$log = Join-Path $LogDir "backup-$stamp.log"
function Log([string]$m, [string]$state = 'INFO') { $line = "$(Get-Date -Format s) $state $m"; Add-Content -Path $log -Value $line; Write-Step $m $state }
$failed = $false
try {
  Log 'backup started'
  # 1. Database (the URI goes through the environment, never the command line or the log).
  $uri = Get-EnvValue (Join-Path $Root 'backend\.env') 'MONGODB_URI'
  if (-not $uri) { throw 'MONGODB_URI is not set in backend\.env' }
  $env:MONGODB_URI = $uri
  Push-Location $Root
  try {
    $out = & node scripts/db/backup.mjs --out $backupDir --keep $Keep --driver 2>&1
    $code = $LASTEXITCODE
  } finally { Pop-Location; Remove-Item Env:MONGODB_URI -ErrorAction SilentlyContinue }
  $out | ForEach-Object { Add-Content -Path $log -Value "    $_" }
  if ($code -ne 0) { throw "database backup failed (exit $code)" }
  $file = Get-ChildItem $backupDir -Filter 'devos-*.ejson.gz' | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  Log "database backup written: $($file.Name) ($([math]::Round($file.Length/1KB)) KB)" 'OK'

  # 2. Verify what was just written.
  Push-Location $Root
  try { $v = & node scripts/db/verify-backup.mjs $file.FullName 2>&1; $vcode = $LASTEXITCODE } finally { Pop-Location }
  $v | ForEach-Object { Add-Content -Path $log -Value "    $_" }
  if ($vcode -ne 0) { throw "backup verification FAILED: $($v -join ' ')" }
  Log "verified: $($v[0])" 'OK'

  # 3. Configuration, DPAPI-encrypted for this Windows user.
  $files = 'backend\.env', 'local-agent\.env', 'deploy\.env.prod' | ForEach-Object { Join-Path $Root $_ } | Where-Object { Test-Path $_ }
  $tmpZip = Join-Path $RunDir "config-$PID.zip"
  try {
    Compress-Archive -Path $files -DestinationPath $tmpZip -Force
    $enc = [Security.Cryptography.ProtectedData]::Protect([IO.File]::ReadAllBytes($tmpZip), $null, 'CurrentUser')
  } finally { Remove-Item $tmpZip -ErrorAction SilentlyContinue }
  $cfg = Join-Path $backupDir "config-$(Get-Date -Format 'yyyy-MM-ddTHH-mm-ss').dpapi"
  [IO.File]::WriteAllBytes($cfg, $enc)
  # Round-trip check: the encrypted file must decrypt again.
  $null = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($cfg), $null, 'CurrentUser')
  Log "configuration ($($files.Count) files) encrypted to $(Split-Path $cfg -Leaf) and test-decrypted" 'OK'
  $old = Get-ChildItem $backupDir -Filter 'config-*.dpapi' | Sort-Object Name -Descending | Select-Object -Skip $Keep
  foreach ($o in $old) { Remove-Item $o.FullName; Log "retention: removed old $($o.Name)" }
} catch {
  $failed = $true
  Log "BACKUP FAILED: $($_.Exception.Message)" 'FAIL'
}
if ($failed) { exit 1 }
Log 'backup finished' 'OK'
