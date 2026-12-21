param(
  [string]$Version = ''
)

$ErrorActionPreference = 'Stop'

$isccCandidates = @(
  "$env:LOCALAPPDATA\Programs\Inno Setup 6\ISCC.exe",
  "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
  "C:\Program Files\Inno Setup 6\ISCC.exe"
)
$iscc = $isccCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $iscc) {
  throw "Inno Setup 6 (ISCC.exe) not found. Install via: winget install JRSoftware.InnoSetup"
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$exeFile = Join-Path (Split-Path -Parent $scriptDir) "MyTinyLibrary.exe"
if (-not (Test-Path $exeFile)) {
  throw "MyTinyLibrary.exe not found at $exeFile. Build rust-server first and copy target\release\MyTinyLibrary.exe to the repository root."
}
$issFile = Join-Path $scriptDir "MyTinyLibrary.iss"
# Optional: pass a version, e.g.  .\build_installer.ps1 -Version 1.2.3
if ($Version) {
  if ($Version -notmatch '^[0-9]+\.[0-9]+\.[0-9]+$') { throw "Invalid version '$Version' (expected e.g. 1.2.3)" }
  & $iscc "/DMyAppVersion=$Version" $issFile
} else {
  & $iscc $issFile
}
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$outFile = Get-ChildItem (Join-Path $scriptDir "output\*.exe") | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($outFile) {
  $mb = [math]::Round($outFile.Length / 1MB, 2)
  Write-Output "Built installer: $($outFile.FullName) ($mb MB)"
}
