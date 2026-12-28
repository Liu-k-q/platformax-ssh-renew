@echo off
setlocal
node.exe "%~dp0scripts\cli.cjs" %*
exit /b %errorlevel%
