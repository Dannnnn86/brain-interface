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

$node = 'C:\Program Files\nodejs\node.exe'
$token = 'D:\projects\42-beam\.project-meta\beam-token.txt'

# --- BEAM session bridge: is the node process alive? ---
$bridge = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*beam-session-bridge.mjs*' }
if (-not $bridge) {
  Log 'session bridge not running — starting'
  Start-Process -FilePath $node `
    -ArgumentList (Join-Path $root 'scripts\beam-session-bridge.mjs'), '--token-file', $token `
    -WorkingDirectory $root -WindowStyle Hidden
}

# --- Exact presence reader (CDP): idle until the desktop is launched with
# --remote-debugging-port=9222; harmless otherwise. ---
$presence = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
  Where-Object { $_.CommandLine -like '*beam-presence.mjs*' }
if (-not $presence) {
  Log 'presence reader not running — starting'
  Start-Process -FilePath $node `
    -ArgumentList (Join-Path $root 'scripts\beam-presence.mjs'), '--token-file', $token `
    -WorkingDirectory $root -WindowStyle Hidden
}

# --- BEAM laptop PDF renderer (v1.0): relay proxies PDF pages here because
# PyMuPDF on the laptop is ~50x faster than pdftoppm on the gateway phone. ---
$renderUp = Get-NetTCPConnection -State Listen -LocalPort 8421 -ErrorAction SilentlyContinue
if (-not $renderUp) {
  Log 'beam pdf renderer not listening on 8421 - starting'
  $renderTok = ((Get-Content $token) | Where-Object { $_ -like 'laptop-ai=*' }) -replace '^laptop-ai=', ''
  if ($renderTok) {
    Start-Process -FilePath 'python' `
      -ArgumentList (Join-Path $root 'scripts\beam-pdf-server.py'), '--token', $renderTok.Trim() `
      -WorkingDirectory $root -WindowStyle Hidden
  }
}
