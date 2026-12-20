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
$issFile = Join-Path $scriptDir "MyTinyLibrary.iss"
& $iscc $issFile
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

$outFile = Get-ChildItem (Join-Path $scriptDir "output\*.exe") | Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($outFile) {
  $mb = [math]::Round($outFile.Length / 1MB, 2)
  Write-Output "Built installer: $($outFile.FullName) ($mb MB)"
}
