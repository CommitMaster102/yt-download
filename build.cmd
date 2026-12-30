@echo off
rem The same as build.sh, for Windows without Git Bash.
setlocal
cd /d "%~dp0"
if not exist dist mkdir dist
set "GIT_INDEX_FILE=%CD%\dist\index"
git read-tree HEAD || exit /b 1
git add .gitattributes LICENSE setup.cmd setup.sh setup helper button || exit /b 1
set "TREE="
for /f %%i in ('git write-tree') do set "TREE=%%i"
if not defined TREE exit /b 1
git archive --prefix=yt-download/ -o dist/yt-download.zip %TREE% LICENSE setup.cmd setup.sh setup helper button || exit /b 1
echo Made dist\yt-download.zip
