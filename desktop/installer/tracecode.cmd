@echo off
"%~dp0..\runtime\node.exe" "%~dp0..\app\bin\tracecode.js" %*
exit /b %errorlevel%
