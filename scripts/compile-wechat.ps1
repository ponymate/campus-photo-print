param([Parameter(Mandatory = $true)][string]$DevToolsPath)
$ErrorActionPreference = 'Stop'
$taskRoot = Split-Path -Parent $PSScriptRoot
$taskCompiler = Join-Path $DevToolsPath 'resources\app.asar.unpacked\node_modules\wcc-exec'
$taskWcc = Join-Path $taskCompiler 'wcc.exe'
$taskWcsc = Join-Path $taskCompiler 'wcsc.exe'
if (-not (Test-Path -LiteralPath $taskWcc)) { throw '未找到官方WXML编译器，请通过-DevToolsPath指定已安装的微信开发者工具目录。' }
Push-Location -LiteralPath $taskRoot
try {
  New-Item -ItemType Directory -Force -Path .local | Out-Null
  $taskPages = (Get-Content -LiteralPath miniprogram\app.json -Raw | ConvertFrom-Json).pages
  $taskTemplates = @($taskPages | ForEach-Object { "miniprogram/$_" + '.wxml' })
  & $taskWcc -o .local\wxml.js @taskTemplates
  if ($LASTEXITCODE -ne 0) { throw 'WXML编译失败' }
  $taskStyles = @(Get-ChildItem -LiteralPath miniprogram -Recurse -Filter *.wxss | ForEach-Object { [IO.Path]::GetRelativePath($taskRoot, $_.FullName) })
  & $taskWcsc -o .local\wxss.js @taskStyles
  if ($LASTEXITCODE -ne 0) { throw 'WXSS编译失败' }
  Write-Output "官方编译通过：$($taskPages.Count)个页面，$($taskStyles.Count)份全局/页面样式。编译产物仅写入.local。"
} finally { Pop-Location }
