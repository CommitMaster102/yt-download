@echo off
title YT Download setup
if exist "%~dp0setup\windows.ps1" goto start
echo.
echo   Unpack the whole zip first: right click it and choose Extract All. Then run setup.cmd from the new folder.
echo.
pause
exit /b 1
:start
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\windows.ps1"
exit /b %errorlevel%
