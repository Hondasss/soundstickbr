@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title SoundStick Studio

rem --- Node.js ---
where node >nul 2>nul
if errorlevel 1 (
  echo No se encontro Node.js ^(version 22 o superior^).
  choice /c SN /m "Instalarlo ahora con winget"
  if errorlevel 2 goto :nonode
  winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements
  set "PATH=%ProgramFiles%\nodejs;%PATH%"
  where node >nul 2>nul || goto :nonode
)

rem --- FFmpeg ---
where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo No se encontro FFmpeg. Sin el no se pueden crear stickers.
  choice /c SN /m "Instalarlo ahora con winget"
  if errorlevel 2 goto :deps
  winget install -e --id Gyan.FFmpeg --accept-source-agreements --accept-package-agreements
  set "PATH=%LOCALAPPDATA%\Microsoft\WinGet\Links;%PATH%"
)

:deps
if not exist "node_modules" (
  echo Instalando dependencias por primera vez...
  call npm install --no-fund --no-audit
  if errorlevel 1 (
    echo Error instalando dependencias.
    pause
    exit /b 1
  )
)

set OPEN_BROWSER=1
node src/server.js
pause
exit /b 0

:nonode
echo.
echo Instala Node.js desde https://nodejs.org y vuelve a abrir este archivo.
pause
exit /b 1
