param(
  [string]$PaperPlatformRoot = '',
  [int]$Port = 7717,
  [string]$HostAddress = '127.0.0.1',
  [string]$McpSet = 'core',
  [string]$NodePath = ''
)

$ErrorActionPreference = 'Stop'

# 1. Resolve Node >= 20
if (-not $NodePath) {
  $cmdNode = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($cmdNode) {
    $NodePath = $cmdNode.Source
  } else {
    $appData = [Environment]::GetFolderPath('ApplicationData')
    if ($appData) {
      $agyNode = Join-Path $appData 'Antigravity\bin\agy-node.cmd'
      if (Test-Path -LiteralPath $agyNode) { $NodePath = $agyNode }
    }
  }
}
if (-not $NodePath -or -not (Test-Path -LiteralPath $NodePath)) {
  throw 'Node.js (>= 20) not found on PATH. Pass -NodePath <path-to-node.exe>.'
}
$nodeOk = & $NodePath -p "Number(process.versions.node.split('.')[0])>=20" 2>$null
if ($LASTEXITCODE -ne 0 -or "$nodeOk".Trim() -ne 'true') {
  throw "Node.js >= 20 is required. Found: $NodePath"
}
$nodePathPosix = $NodePath.Replace('\', '/')

# 2. Resolve paper-platform root
if (-not $PaperPlatformRoot) {
  $envRoot = $env:PAPER_PLATFORM_ROOT
  $sibling = Join-Path (Split-Path -Parent $PSScriptRoot) 'paper-platform'
  if ($envRoot -and (Test-Path -LiteralPath $envRoot)) {
    $PaperPlatformRoot = $envRoot
  } elseif (Test-Path -LiteralPath $sibling) {
    $PaperPlatformRoot = $sibling
  } else {
    throw 'Could not locate paper-platform. Pass -PaperPlatformRoot <path> or set PAPER_PLATFORM_ROOT.'
  }
}
$resolvedPlatform = (Resolve-Path -LiteralPath $PaperPlatformRoot).Path
$mcpEntry = Join-Path $resolvedPlatform 'packages\mcp\src\index.mjs'
$panelEntry = Join-Path $resolvedPlatform 'packages\panel\server.mjs'
if (-not (Test-Path -LiteralPath $mcpEntry)) { throw "Missing MCP entry: $mcpEntry" }
if (-not (Test-Path -LiteralPath $panelEntry)) { throw "Missing Panel entry: $panelEntry" }

# 3. Copy plugin into ~/.gemini/config/plugins/agy-paper-studio
$TargetDir = Join-Path $env:USERPROFILE '.gemini\config\plugins\agy-paper-studio'
New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null

foreach ($item in @('plugin.json', 'mcp_config.json', 'assets', 'scripts', 'sidecars', 'skills', 'README.md', 'LICENSE')) {
  $src = Join-Path $PSScriptRoot $item
  $dst = Join-Path $TargetDir $item
  if (Test-Path -LiteralPath $src) {
    if (Test-Path -LiteralPath $src -PathType Container) {
      Copy-Item -LiteralPath $src -Destination $TargetDir -Recurse -Force
    } else {
      Copy-Item -LiteralPath $src -Destination $dst -Force
    }
  }
}

# 4. Write local runtime config (ignored by git)
$localCfg = [ordered]@{
  platformRoot = $resolvedPlatform
  host         = $HostAddress
  port         = $Port
  mcpSet       = $McpSet
  nodePath     = $nodePathPosix
}
$cfgJson = $localCfg | ConvertTo-Json -Depth 3
[System.IO.File]::WriteAllText((Join-Path $TargetDir '.paper-studio-config.json'), $cfgJson + "`n", [System.Text.UTF8Encoding]::new($false))

# 5. Pin sidecar command to resolved Node path (leaves repo sidecar.json portable)
$sidecarJsonPath = Join-Path $TargetDir 'sidecars\paper-studio\sidecar.json'
$sidecarCfg = Get-Content -LiteralPath $sidecarJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
$sidecarCfg.command = $nodePathPosix
[System.IO.File]::WriteAllText($sidecarJsonPath, ($sidecarCfg | ConvertTo-Json -Depth 6) + "`n", [System.Text.UTF8Encoding]::new($false))

Write-Host "Installed agy-paper-studio -> $TargetDir"
Write-Host "  platformRoot = $resolvedPlatform"
Write-Host "  backend      = http://${HostAddress}:${Port}"
Write-Host "  node         = $nodePathPosix"
Write-Host "Restart Antigravity (or refresh Customizations) to surface the Paper Studio side panel."
