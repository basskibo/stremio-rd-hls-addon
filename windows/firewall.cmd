@echo off
rem Pokrece se kao administrator iz install.cmd / uninstall.cmd. "remove" = samo brisanje pravila.
netsh advfirewall firewall delete rule name="iPad HLS" >nul 2>&1
if /i "%~1"=="remove" exit /b 0
netsh advfirewall firewall add rule name="iPad HLS" dir=in action=allow protocol=TCP localport=3000 remoteip=localsubnet profile=any >nul
