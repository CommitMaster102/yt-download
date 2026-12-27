@echo off
rem The same as build.sh, for Windows without Git Bash.
setlocal
cd /d "%~dp0"
if not exist dist mkdir dist
set "CHANGES=HEAD"
for /f %%i in ('git stash create') do set "CHANGES=%%i"
git archive --prefix=yt-download/ -o dist/yt-download.zip %CHANGES% LICENSE setup.cmd setup.sh setup helper button || exit /b 1
echo Made dist\yt-download.zip
