<#
.SYNOPSIS
  Store one secret in a .env file without it appearing on screen, in history or in logs.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\config\set-secret.ps1 -Key MONGODB_URI_ATLAS

  The value is typed or pasted at a masked prompt (Read-Host -AsSecureString),
  written to backend\.env (git-ignored), and never echoed. An existing line for
  the same key is replaced; every other line is kept unchanged.
#>
param(
  [Parameter(Mandatory = $true)][ValidatePattern('^[A-Z][A-Z0-9_]*$')][string]$Key,
  [string]$File = (Join-Path $PSScriptRoot '..\..\backend\.env')
)
$ErrorActionPreference = 'Stop'

$secure = Read-Host -AsSecureString "Paste the value for $Key (input is hidden), then press Enter"
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
  $value = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
} finally {
  [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
}
$value = $value.Trim()
if (-not $value) { Write-Error 'Empty value: nothing written.'; exit 1 }
if ($value -match "[`r`n]") { Write-Error 'The value contains a line break: nothing written.'; exit 1 }

$path = [IO.Path]::GetFullPath($File)
$lines = @()
if (Test-Path $path) { $lines = [IO.File]::ReadAllLines($path) }
$found = $false
$out = foreach ($l in $lines) {
  if ($l -match "^$Key=") { $found = $true; "$Key=$value" } else { $l }
}
if (-not $found) { $out = @($out) + "$Key=$value" }
# UTF-8 without BOM, so dotenv reads the first key correctly.
[IO.File]::WriteAllLines($path, [string[]]$out, (New-Object Text.UTF8Encoding $false))
$value = $null
Write-Host "$Key saved to $path ($(if ($found) { 'replaced' } else { 'added' })). The value was not displayed."
