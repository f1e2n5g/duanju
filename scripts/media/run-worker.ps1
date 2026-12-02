# 常驻媒体处理：持续领取任务，进程意外退出后 15 秒自动重启。
# 用法：powershell -ExecutionPolicy Bypass -File scripts/media/run-worker.ps1 -Server <站点地址> -TokenFile <凭证文件>
param(
  [Parameter(Mandatory = $true)][string]$Server,
  [Parameter(Mandatory = $true)][string]$TokenFile,
  [string]$WorkDir = "$PSScriptRoot\..\..\.media-work\jobs",
  [string]$LogFile = "$PSScriptRoot\..\..\.media-work\worker.log"
)
$ErrorActionPreference = "Continue"
$script = Join-Path $PSScriptRoot "wkkw-media.mjs"
New-Item -ItemType Directory -Force (Split-Path $LogFile) | Out-Null
while ($true) {
  Add-Content $LogFile "$(Get-Date -Format s) 启动处理工具"
  node $script work --server $Server --token-file $TokenFile --workdir $WorkDir *>> $LogFile
  Add-Content $LogFile "$(Get-Date -Format s) 处理工具退出（代码 $LASTEXITCODE），15 秒后重启"
  Start-Sleep -Seconds 15
}
