@echo off
setlocal
title Desklink Host
pushd "%~dp0" || exit /b 1
"%~dp0DesklinkHost.exe"
set "result=%errorlevel%"
if not "%result%"=="0" pause
popd
exit /b %result%
