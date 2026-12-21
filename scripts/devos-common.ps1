# Shared helpers for the DevOS Windows scripts (dot-sourced; not run directly).
$ErrorActionPreference = 'Stop'
$script:Root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$script:RunDir = Join-Path $Root '.devos-data\run'
$script:LogDir = Join-Path $Root '.devos-data\logs'
New-Item -ItemType Directory -Force $RunDir, $LogDir | Out-Null

# Local-mode services: how to start them and how to recognise our own process.
$script:LocalServices = [ordered]@{
  mongo    = @{ Exe = (Join-Path $Root 'node_modules\.cache\mongodb-memory-server\mongod-x64-win32-8.3.16.exe'); Args = @('--dbpath', (Join-Path $Root '.devos-data\mongo'), '--bind_ip', '127.0.0.1', '--port', '27017', '--logpath', (Join-Path $LogDir 'mongod.log'), '--logappend'); Cwd = $Root; Port = 27017; Match = 'mongod' }
  backend  = @{ Exe = 'node'; Args = @('dist/server.js'); Cwd = (Join-Path $Root 'backend'); Port = 4000; Match = 'dist[/\\]server\.js' }
  frontend = @{ Exe = 'node'; Args = @((Join-Path $Root 'node_modules\next\dist\bin\next'), 'start', '-p', '3000'); Cwd = (Join-Path $Root 'frontend'); Port = 3000; Match = 'next.*start' }
  agent    = @{ Exe = 'node'; Args = @('dist/main.js'); Cwd = (Join-Path $Root 'local-agent'); Port = $null; Match = 'dist[/\\]main\.js' }
}

function Get-EnvValue([string]$File, [string]$Key) {
  if (-not (Test-Path $File)) { return $null }
  $line = Select-String -Path $File -Pattern "^$Key=(.*)$" | Select-Object -First 1
  if ($line) { return $line.Matches[0].Groups[1].Value.Trim() } else { return $null }
}

function Test-LocalMongoNeeded {
  $uri = Get-EnvValue (Join-Path $Root 'backend\.env') 'MONGODB_URI'
  return (-not $uri) -or ($uri -match '^mongodb://(127\.0\.0\.1|localhost)')
}

# Our process for a service, or $null: the PID file must point at a live process whose
# command line matches the service, so a reused PID is never mistaken for ours.
function Get-ServiceProcess([string]$Name) {
  $pidFile = Join-Path $RunDir "$Name.pid"
  if (-not (Test-Path $pidFile)) { return $null }
  $procId = [int](Get-Content $pidFile -Raw)
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
  if ($p -and $p.CommandLine -match $LocalServices[$Name].Match) { return $p }
  Remove-Item $pidFile -ErrorAction SilentlyContinue
  return $null
}

function Get-PortOwner([int]$Port) {
  $c = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $c) { return $null }
  $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue
  return [pscustomobject]@{ Pid = $c.OwningProcess; Name = $p.ProcessName }
}

function Find-Docker {
  $cmd = Get-Command docker -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  foreach ($p in 'E:\Docker\Program\resources\bin\docker.exe', 'C:\Program Files\Docker\Docker\resources\bin\docker.exe') { if (Test-Path $p) { return $p } }
  return $null
}

function Invoke-Http([string]$Url) {
  try { return (Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 5).StatusCode } catch { if ($_.Exception.Response) { return [int]$_.Exception.Response.StatusCode } return 0 }
}

function Write-Step([string]$Text, [string]$State = 'INFO') {
  $color = @{ OK = 'Green'; FAIL = 'Red'; WARN = 'Yellow'; INFO = 'Gray'; SKIP = 'DarkGray' }[$State]
  Write-Host ("{0,-5} {1}" -f $State, $Text) -ForegroundColor $color
}

# True when the Docker engine answers. Windows PowerShell 5.1 turns a native
# command's stderr into a terminating error under 'Stop', so check in a scope
# that tolerates it.
function Test-DockerEngine([string]$Docker) {
  $ErrorActionPreference = 'Continue'
  $null = & $Docker info --format '{{.ServerVersion}}' 2>&1
  return ($LASTEXITCODE -eq 0)
}
