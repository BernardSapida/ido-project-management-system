@echo off
REM Double-click to set up and start IPMS. Right-click > Run as administrator the
REM first time so it can open the firewall ports.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0ipms.ps1" %*
echo.
pause
