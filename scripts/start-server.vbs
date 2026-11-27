' start-server.vbs — invisible launcher for the Brain Interface server.
' Invoked by the "BrainInterfaceServer" scheduled task at logon.
' Runs node fully hidden (window style 0) with output appended to a log file.
' The env var is set inside the cmd line (WScript Environment("PROCESS")
' changes proved unreliable under the scheduled task context).
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = "D:\projects\44-brain-interface"
' BRAIN_EXTRA_HOSTS: bind the 3D brain to the Tailscale interface too so
' BEAM (phone) can reach it. 127.0.0.1 stays primary for the reporter plugin.
sh.Run "cmd /c ""set BRAIN_EXTRA_HOSTS=100.65.71.54&& ""C:\Program Files\nodejs\node.exe"" server\src\index.js --serve-web >> data\server-autostart.log 2>&1""", 0, False

' v0.8: BEAM ⇄ opencode session bridge (phone messages drive live sessions).
' Separate hidden process; its own log lives in ~/.beam-session-bridge.log.
sh.Run "cmd /c ""C:\Program Files\nodejs\node.exe"" scripts\beam-session-bridge.mjs --token-file D:\projects\42-beam\.project-meta\beam-token.txt >> data\beam-bridge-autostart.log 2>&1""", 0, False
