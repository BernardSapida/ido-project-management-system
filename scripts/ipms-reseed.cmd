@echo off
REM Double-click to WIPE all IPMS data and re-seed the starting accounts (with
REM their signatures) and the demo requests. Asks you to type RESEED first.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0ipms.ps1" reseed %*
echo.
pause
