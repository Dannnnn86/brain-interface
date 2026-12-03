# Brain Interface + BEAM session bridge watchdog (v1.0.1)
# Runs every 5 minutes from the "BrainInterfaceWatchdog" scheduled task.
# Restarts whichever process is missing; never touches a healthy one.
# v1.0.1: also revives the BEAM gateway (Termux on the vivo phone) over
# wireless ADB when the relay is down but the phone is reachable.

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

# --- BEAM gateway (vivo phone): relay down but phone reachable -> revive
# Termux over wireless ADB. Android kills Termux under memory pressure even
# when battery-whitelisted; the on-phone supervisor cannot restart itself, so
# this is the only automatic recovery path. Idempotent: ~/beam-revive.sh only
# starts what is missing. Skips instantly when the relay is healthy.
$beamForce = ($env:BEAM_FORCE_REVIVE -eq '1')
$beamHealth = '000'
try { $beamHealth = (& curl.exe -s -m 3 -o NUL -w '%{http_code}' 'http://100.71.157.83:8420/health') } catch {}
if ($beamHealth -ne '200' -or $beamForce) {
  $gw = '100.71.157.83'
  if (-not (Test-Connection -ComputerName $gw -Count 1 -Quiet)) {
    Log 'beam relay down, gateway unreachable on the tailnet - cannot revive'
  } else {
    $adb = 'C:\Users\danhe\platform-tools\adb.exe'
    $serial = (& $adb devices) | ForEach-Object {
      if ($_ -match '^(\S+)\s+device$') { $Matches[1] }
    } | Where-Object { $_ -match '192\.168\.0\.101|^adb-' } | Select-Object -First 1
    if (-not $serial) {
      Log 'beam relay down, gateway up, no wireless ADB device - manual revive needed'
    } else {
      # Termux must have a process for run-as to attach; launching the app
      # also lets .bashrc start things on its own.
      $tmux = (& $adb -s $serial shell 'pidof com.termux') 2>$null
      if (-not $tmux) {
        & $adb -s $serial shell 'monkey -p com.termux 1' | Out-Null
        Start-Sleep -Seconds 6
      }
      $revive = (& $adb -s $serial shell 'run-as com.termux /data/data/com.termux/files/usr/bin/bash /data/data/com.termux/files/home/beam-revive.sh') 2>$null
      Log ("beam revive attempt via adb $serial -> " + ($revive -join ' '))
      for ($i = 0; $i -lt 9; $i++) {
        Start-Sleep -Seconds 5
        $h = '000'
        try { $h = (& curl.exe -s -m 3 -o NUL -w '%{http_code}' 'http://100.71.157.83:8420/health') } catch {}
        if ($h -eq '200') { break }
      }
      if ($h -eq '200') { Log 'beam relay REVIVED' } else { Log 'beam revive failed (see phone logs)' }
    }
  }
}
