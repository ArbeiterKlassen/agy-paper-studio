$ErrorActionPreference = 'Stop'
$TargetDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-paper-studio'
if (Test-Path -LiteralPath $TargetDir) {
  Remove-Item -LiteralPath $TargetDir -Recurse -Force
  Write-Host "Removed $TargetDir (shared Paper Studio backend process left untouched)."
} else {
  Write-Host "Not installed at $TargetDir"
}
