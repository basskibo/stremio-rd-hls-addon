@echo off
rem Uklanja automatsko pokretanje i firewall pravilo (fajlovi u ovom folderu ostaju).
call "%~dp0stop.cmd"
del "%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ipad-hls.vbs" >nul 2>&1
powershell -NoProfile -Command "Start-Process -FilePath '%~dp0firewall.cmd' -ArgumentList remove -Verb RunAs -Wait -WindowStyle Hidden"
echo iPad HLS vise nece da se pokrece uz Windows. Folder mozes slobodno da obrises.
pause
