# Brain Interface + BEAM session bridge watchdog (v0.9.1)
# Runs every 5 minutes from the "BrainInterfaceWatchdog" scheduled task.
# Restarts whichever process is missing; never touches a healthy one.

$ErrorActionPreference = 'SilentlyContinue'
$root = 'D:\projects\44-brain-interface'

function Log($msg) {
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $msg
  Add-Content -Path (Join-Path $root 'data\watchdog.log') -Value $line -Encoding UTF8
}

# --- brain server: is 3030 listening? ---
$listening = Get-NetTCPConnection -State Listen -LocalPort 3030 -ErrorAction SilentlyContinue
if (-not $listening) {
  Log 'brain server not listening on 3030 — starting'
  & wscript.exe (Join-Path $root 'scripts\start-server.vbs')
  Start-Sleep -Seconds 5
}

# --- BEAM session bridge: is the node process alive? ---
$bridge = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*beam-session-bridge.mjs*' }
if (-not $bridge) {
  Log 'session bridge not running — starting'
  $node = 'C:\Program Files\nodejs\node.exe'
  Start-Process -FilePath $node `
    -ArgumentList (Join-Path $root 'scripts\beam-session-bridge.mjs'),
                  '--token-file', 'D:\projects\42-beam\.project-meta\beam-token.txt' `
    -WorkingDirectory $root -WindowStyle Hidden
}
