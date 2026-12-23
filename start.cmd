@echo off
chcp 65001 >nul
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [错误] 没找到 Node.js。
  echo 请先打开 https://nodejs.org/zh-cn 下载 LTS 版本安装，
  echo 安装完重新双击这个文件。
  echo.
  pause
  exit /b 1
)

title HFUT WebVPN 本地网关
node wizard.mjs
if errorlevel 1 pause
