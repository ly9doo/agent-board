function Test-BoardNode([string]$Candidate) {
  if (-not $Candidate -or -not (Test-Path -LiteralPath $Candidate -PathType Leaf)) { return $false }
  try {
    $Probe = 'const [a,b]=process.versions.node.split(".").map(Number);if(a<22||(a===22&&b<13))process.exit(1);const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(":memory:");db.prepare("SELECT 1").get();db.close()'
    # Windows PowerShell 5.1 会改写原生命令参数中的引号；脚本从 stdin 读取。
    $Probe | & $Candidate --no-warnings - *> $null
    return ($LASTEXITCODE -eq 0)
  } catch { return $false }
}

function Resolve-BoardNode {
  $Version = 'v24.23.0'
  $Architecture = $env:PROCESSOR_ARCHITEW6432
  if (-not $Architecture) { $Architecture = $env:PROCESSOR_ARCHITECTURE }
  switch ($Architecture) {
    'ARM64' { $Arch = 'arm64' }
    'AMD64' { $Arch = 'x64' }
    default { throw "当前处理器架构不支持自动安装 Node：$Architecture" }
  }
  $Base = $env:LOCALAPPDATA
  if (-not $Base) { $Base = Join-Path $env:USERPROFILE 'AppData\Local' }
  $Root = Join-Path $Base 'AgentBoard\runtime'
  $Release = "node-$Version-win-$Arch"
  $Managed = Join-Path $Root "$Release\node.exe"
  Write-Host '[1/4] 检测 Node.js 与内置 SQLite…'
  $OnPath = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
  foreach ($Candidate in @($env:AGENT_BOARD_NODE, $Managed, $OnPath.Source)) {
    if (Test-BoardNode $Candidate) { Write-Host '运行环境已就绪'; return $Candidate }
  }

  New-Item -ItemType Directory -Path $Root -Force | Out-Null
  # 文件独占锁会在进程退出时由系统释放，不会留下失效的安装锁。
  $Lock = $null
  $Stage = $null
  try {
    for ($i = 0; $i -lt 360 -and -not $Lock; $i++) {
      try { $Lock = [IO.File]::Open((Join-Path $Root 'install.lock'), 'OpenOrCreate', 'ReadWrite', 'None') }
      catch { if ($i -eq 0) { Write-Host '正在等待另一窗口完成环境安装…' }; Start-Sleep -Seconds 1 }
    }
    if (-not $Lock) { throw '等待另一安装进程超时，请稍后重试' }
    if (Test-BoardNode $Managed) { return $Managed }
    $ArchiveName = "$Release.zip"
    $Expected = $null
    foreach ($Line in (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'SHASUMS256.txt'))) {
      if ($Line -match '^([a-f0-9]{64})\s+(\S+)$' -and $Matches[2] -eq $ArchiveName) { $Expected = $Matches[1] }
    }
    if (-not $Expected) { throw '安装包缺少可信 Node 校验信息，请重新下载 Agent Board' }
    $Stage = Join-Path $Root ('.install-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $Stage | Out-Null
    $Archive = Join-Path $Stage $ArchiveName
    $Uri = "https://npmmirror.com/mirrors/node/$Version/$ArchiveName"
    Write-Host "[2/4] 从国内镜像下载 Node.js $Version（npmmirror.com）…"
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    Invoke-WebRequest -Uri $Uri -OutFile $Archive -UseBasicParsing -TimeoutSec 300
    Write-Host '[3/4] 校验 SHA-256 并安装…'
    if ((Get-FileHash -LiteralPath $Archive -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Expected) { throw 'Node 下载文件校验不符，已取消安装，请重试' }
    Expand-Archive -LiteralPath $Archive -DestinationPath $Stage -Force
    $Unpacked = Join-Path $Stage $Release
    if (-not (Test-BoardNode (Join-Path $Unpacked 'node.exe'))) { throw '下载的 Node 无法运行或 SQLite 不可用，请检查系统版本' }
    $Destination = Join-Path $Root $Release
    if (Test-Path -LiteralPath $Destination) { Remove-Item -LiteralPath $Destination -Recurse -Force }
    Move-Item -LiteralPath $Unpacked -Destination $Destination
    Write-Host 'Node.js / SQLite 已准备完成，无需另装 Python / SQLite'
    return $Managed
  } finally {
    if ($Stage -and (Test-Path -LiteralPath $Stage)) { Remove-Item -LiteralPath $Stage -Recurse -Force }
    if ($Lock) { $Lock.Dispose() }
  }
}
