' Windowless launcher for the Brain Interface watchdog.
' The scheduled task runs THIS (wscript = GUI subsystem, never a console
' window) instead of powershell.exe directly, which flashed a terminal every
' 5 minutes on Windows 11 even with -WindowStyle Hidden.
Set sh = CreateObject("WScript.Shell")
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ""D:\projects\44-brain-interface\scripts\watchdog.ps1""", 0, False
