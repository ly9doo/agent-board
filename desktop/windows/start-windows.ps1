param(
  [int]$Port = 0,
  [switch]$CreateShortcut
)

$ErrorActionPreference = 'Stop'
$BoardDir = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
# 端口：-Port 参数优先；没给时用环境变量 AGENT_BOARD_PORT（更新器重启时传的是上一版服务的端口，start.sh 与看板本身用的也是这个名字），都没有才用 18765
if ($Port -le 0) {
  $Port = 18765
  $FromEnv = 0
  if ([int]::TryParse($env:AGENT_BOARD_PORT, [ref]$FromEnv) -and $FromEnv -ge 1 -and $FromEnv -le 65535) { $Port = $FromEnv }
}
$Url = "http://127.0.0.1:$Port/?splash=1"
$HealthUrl = "http://127.0.0.1:$Port/api/health"

function Test-BoardHealth {
  try {
    $resp = Invoke-WebRequest -Uri $HealthUrl -UseBasicParsing -TimeoutSec 1
    return ($resp.StatusCode -eq 200)
  } catch {
    return $false
  }
}

if ($CreateShortcut) {
  $Desktop = [Environment]::GetFolderPath('Desktop')
  $ShortcutPath = Join-Path $Desktop 'Agent Board.lnk'
  $Shell = New-Object -ComObject WScript.Shell
  $Shortcut = $Shell.CreateShortcut($ShortcutPath)
  $Shortcut.TargetPath = 'powershell.exe'
  $Shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$PSCommandPath`" -Port $Port"
  $Shortcut.WorkingDirectory = $BoardDir
  $Shortcut.Description = 'Agent Board 多 Agent 实时监控看板'
  $Shortcut.Save()
  Write-Host "已创建桌面快捷方式：$ShortcutPath"
  exit 0
}

if (-not (Test-BoardHealth)) {
  # Node：环境变量 AGENT_BOARD_NODE 指定的优先（与 start.sh 同一约定；更新器重启时传的是上一版服务用的那个 Node），没有再找 PATH 上的 node
  $NodeSource = $null
  if ($env:AGENT_BOARD_NODE -and (Test-Path -LiteralPath $env:AGENT_BOARD_NODE -PathType Leaf)) {
    $NodeSource = $env:AGENT_BOARD_NODE
  } else {
    $NodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($NodeCmd) { $NodeSource = $NodeCmd.Source }
  }
  if (-not $NodeSource) {
    throw '未找到 node，请先安装 Node.js (>= 22.13) 并加入 PATH，或用环境变量 AGENT_BOARD_NODE 指定它的位置。'
  }
  $env:AGENT_BOARD_PORT = "$Port"
  Start-Process -FilePath $NodeSource -ArgumentList 'server.mjs' -WorkingDirectory $BoardDir -WindowStyle Hidden | Out-Null

  for ($i = 0; $i -lt 32; $i++) {
    Start-Sleep -Milliseconds 250
    if (Test-BoardHealth) { break }
  }
  if (-not (Test-BoardHealth)) {
    throw "Agent Board 服务在端口 $Port 启动超时。"
  }
}

$BrowserCandidates = @(
  "$env:ProgramFiles(x86)\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
  "$env:ProgramFiles\Google\Chrome\Application\chrome.exe",
  "$env:LocalAppData\Google\Chrome\Application\chrome.exe"
)
$Browser = $BrowserCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($Browser) {
  Start-Process -FilePath $Browser -ArgumentList "--app=$Url", '--window-size=1320,840' | Out-Null
} else {
  Start-Process $Url | Out-Null
}
