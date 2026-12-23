@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [错误] 没找到 Node.js。请先到 https://nodejs.org/zh-cn 安装 LTS 版本。
  echo.
  pause
  exit /b 1
)

start "" powershell.exe -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0tray.ps1"
