@echo off
rem Instalacija: pokretanje uz Windows (bez prozora), dozvola u firewall-u, start odmah.
setlocal
cd /d "%~dp0"

if not exist ".env" (
  copy ".env.example" ".env" >nul
  echo Upisi svoj Real-Debrid token u RD_TOKEN= ^(https://real-debrid.com/apitoken^), sacuvaj i zatvori Notepad.
  notepad ".env"
)

echo Firewall: dozvoljavam port 3000 za kucnu mrezu ^(trazi administratorsku dozvolu^)...
powershell -NoProfile -Command "Start-Process -FilePath '%~dp0firewall.cmd' -Verb RunAs -Wait -WindowStyle Hidden"

set "STARTUP=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
> "%STARTUP%\ipad-hls.vbs" echo CreateObject("WScript.Shell").Run "wscript.exe ""%~dp0run-hidden.vbs""", 0, False

call "%~dp0stop.cmd" >nul
start "" wscript.exe "%~dp0run-hidden.vbs"

echo.
echo Gotovo. Server radi u pozadini i pokretace se sam pri svakom ukljucivanju racunara.
echo Na iPadu otvori:  http://IP-OVOG-RACUNARA:3000/   ^(tacna adresa je na vrhu fajla server.log^)
timeout /t 3 >nul
if exist server.log type server.log
echo.
pause
