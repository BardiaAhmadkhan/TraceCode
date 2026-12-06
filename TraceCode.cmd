@echo off
setlocal
pushd "%~dp0" || exit /b 1
node -e "const fs=require('node:fs'),p=require('node:path'); for(const [name,wanted] of Object.entries(require('./package.json').dependencies)){const file=require.resolve.paths(name).map(dir=>p.join(dir,name,'package.json')).find(f=>fs.existsSync(f));if(!file||JSON.parse(fs.readFileSync(file)).version!==wanted)process.exit(1)}" >nul 2>nul
if errorlevel 1 (
  echo Installing TraceCode's dependencies...
  if exist "package-lock.json" (
    call npm.cmd ci --no-audit --no-fund || goto :failed
  ) else (
    call npm.cmd install --omit=dev --no-audit --no-fund || goto :failed
  )
)
if "%~1"=="" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0desktop\Start.ps1"
) else (
  node "bin\tracecode.js" studio %*
)
if errorlevel 1 goto :failed
popd
exit /b 0
:failed
echo TraceCode could not start. See the message above.
pause
popd
exit /b 1
