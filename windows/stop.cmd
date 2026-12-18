@echo off
rem Zaustavlja iPad HLS server (i nadzorni skript koji ga ponovo pokrece).
powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='wscript.exe'\" | Where-Object { $_.CommandLine -like '*run-hidden.vbs*' } | Invoke-CimMethod -MethodName Terminate | Out-Null"
taskkill /im ipad-hls.exe /f >nul 2>&1
echo iPad HLS je zaustavljen.
