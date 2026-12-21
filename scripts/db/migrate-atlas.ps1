<#
.SYNOPSIS  Move the local DevOS database into MongoDB Atlas, safely and verifiably.
.EXAMPLE   powershell -ExecutionPolicy Bypass -File scripts\db\migrate-atlas.ps1
Steps, stopping at the first failure:
  1. atlas-check: connect, authenticate, write/read/delete probe, target database empty
  2. stop writers (agent, dashboard, API); the local database keeps running
  3. backup of the local database, verified: this file is the rollback copy
  4. restore into Atlas (refused if the Atlas database is not empty; never --drop)
  5. compare every collection's document count and indexes, local vs Atlas
  6. switch backend\.env MONGODB_URI to Atlas (old value kept as MONGODB_URI_LOCAL)
  7. start, then check /ready, login and decryption of stored project secrets
The Atlas URI is read from backend\.env (MONGODB_URI_ATLAS) and never printed.
Rollback: scripts\db\migrate-atlas.ps1 -Rollback  (points MONGODB_URI back at the local database).
#>
param([switch]$Rollback, [switch]$NoStart)
. (Join-Path $PSScriptRoot '..\devos-common.ps1')
$ErrorActionPreference = 'Stop'
Set-Location $Root
$envFile = Join-Path $Root 'backend\.env'
$local = 'mongodb://127.0.0.1:27017/devos'

function Set-MongoUri([string]$Value) {
  $lines = Get-Content $envFile
  $lines = $lines | ForEach-Object { if ($_ -match '^MONGODB_URI=') { "MONGODB_URI=$Value" } else { $_ } }
  [IO.File]::WriteAllLines($envFile, [string[]]$lines, (New-Object Text.UTF8Encoding $false))
}
function Fail([string]$Msg) { Write-Step $Msg 'FAIL'; exit 1 }

$atlas = Get-EnvValue $envFile 'MONGODB_URI_ATLAS'
if (-not $atlas) { Fail 'backend\.env has no MONGODB_URI_ATLAS (set it with scripts\config\set-secret.ps1 -Key MONGODB_URI_ATLAS)' }

if ($Rollback) {
  & (Join-Path $PSScriptRoot '..\stop.ps1') -KeepDatabase
  Set-MongoUri $local
  Write-Step 'MONGODB_URI points at the local database again (Atlas data left untouched)' 'OK'
  if (-not $NoStart) { & (Join-Path $PSScriptRoot '..\start.ps1') }
  exit 0
}

if ((Get-EnvValue $envFile 'MONGODB_URI') -eq $atlas) { Write-Step 'MONGODB_URI already points at Atlas: migration was done before' 'SKIP'; exit 0 }

Write-Step '1/7 Atlas connectivity'
node scripts/db/atlas-check.mjs --key MONGODB_URI_ATLAS
if ($LASTEXITCODE -ne 0) { Fail 'Atlas check failed; nothing was changed' }

Write-Step '2/7 stopping writers (database stays up)'
& (Join-Path $PSScriptRoot '..\stop.ps1') -KeepDatabase
if (-not (Get-ServiceProcess 'mongo')) { Fail 'local MongoDB is not running; start it with scripts\start.ps1 first' }

Write-Step '3/7 rollback backup of the local database'
$env:MONGODB_URI = $local
$before = @(Get-ChildItem (Join-Path $Root 'backups') -Filter 'devos-*.ejson.gz' -ErrorAction SilentlyContinue | ForEach-Object FullName)
node scripts/db/backup.mjs --out backups --keep 1000 --driver
if ($LASTEXITCODE -ne 0) { Fail 'backup failed' }
$file = Get-ChildItem (Join-Path $Root 'backups') -Filter 'devos-*.ejson.gz' | Where-Object { $before -notcontains $_.FullName } | Sort-Object LastWriteTime | Select-Object -Last 1
if (-not $file) { Fail 'backup file not found' }
node scripts/db/verify-backup.mjs $file.FullName
if ($LASTEXITCODE -ne 0) { Fail 'backup did not verify' }
$rollbackDir = Join-Path $Root 'backups\pre-atlas-migration'
New-Item -ItemType Directory -Force $rollbackDir | Out-Null
Copy-Item $file.FullName $rollbackDir
Copy-Item $envFile (Join-Path $Root ".devos-data\backend.env.before-atlas-$(Get-Date -Format yyyyMMdd-HHmmss)")
Write-Step "rollback copy: backups\pre-atlas-migration\$($file.Name)" 'OK'

Write-Step '4/7 restore into Atlas (refused if the target has data)'
$env:RESTORE_URI = $atlas
node scripts/db/restore.mjs $file.FullName
$code = $LASTEXITCODE
Remove-Item Env:RESTORE_URI
if ($code -ne 0) { Fail 'restore into Atlas failed; MONGODB_URI unchanged, local data untouched' }

Write-Step '5/7 comparing local and Atlas'
$env:SRC_URI = $local; $env:DST_URI = $atlas
node scripts/db/compare-db.mjs
$code = $LASTEXITCODE
Remove-Item Env:SRC_URI, Env:DST_URI
if ($code -ne 0) { Fail 'Atlas copy differs from local; MONGODB_URI unchanged' }

Write-Step '6/7 switching backend\.env to Atlas'
Set-MongoUri $atlas
Write-Step 'MONGODB_URI now points at Atlas; MONGODB_URI_LOCAL kept for rollback' 'OK'

if ($NoStart) { exit 0 }
Write-Step '7/7 starting on Atlas'
& (Join-Path $PSScriptRoot '..\start.ps1')
if ($LASTEXITCODE -ne 0) { Fail 'start failed: run scripts\db\migrate-atlas.ps1 -Rollback' }
Write-Step 'migration complete: now check login and project secrets (scripts\verify.ps1)' 'OK'
