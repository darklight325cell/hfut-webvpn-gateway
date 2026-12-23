@echo off
chcp 65001 >nul
cd /d "%~dp0"
title HFUT WebVPN - 更新 ticket

node gateway.mjs ticket
echo.
pause
