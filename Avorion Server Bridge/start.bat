@echo off
title RG Family Avorion Server Bridge
cd /d "%~dp0"
echo Starting RG Family Avorion Server Bridge (Port 3007)...
if not exist "node_modules" (
  echo Installing dependencies...
  call npm install
)
node avorion-bridge.js
pause
