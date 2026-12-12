@echo off
chcp 65001 >nul
title Everything Down
cd /d "%~dp0.."

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   [!] 没有找到 Node.js
  echo.
  echo   Everything Down 需要 Node.js 18 或更高版本。
  echo   打开 https://nodejs.org 下载 LTS 版本，装完再双击这个文件。
  echo.
  pause
  exit /b 1
)

echo.
echo   正在启动 Everything Down 工作台...
echo   浏览器会自动打开，关掉这个黑窗口就停止。
echo.

node "%~dp0..\bin\cli.js" serve --open
if errorlevel 1 (
  echo.
  echo   启动失败，把上面的报错截图反馈。
  pause
)
