@echo off
chcp 65001 >nul
cd /d "%~dp0"
title Agent Office
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js를 찾을 수 없습니다. https://nodejs.org 에서 Node.js 22 이상을 설치한 뒤 다시 실행하세요.
  pause
  exit /b 1
)
rem 직원은 이 컴퓨터에 설치되어 로그인된 Claude Code로 일한다. 없으면 미리 알린다.
if defined CLAUDE_EXE goto ready
if exist "%USERPROFILE%\.local\bin\claude.exe" goto ready
where claude >nul 2>nul
if errorlevel 1 (
  echo Claude Code를 찾을 수 없습니다.
  echo https://claude.com/claude-code 에서 설치한 뒤, 명령 창에서 claude 를 한 번 실행해 로그인하고 다시 실행하세요.
  pause
  exit /b 1
)
:ready
rem OFFICE_SUPERVISED lets the office restart itself from the admin panel: it ends with code 75 and this loop starts it again.
if not defined OFFICE_OPEN set OFFICE_OPEN=1
set OFFICE_SUPERVISED=1
:run
node server.mjs
if %errorlevel%==75 (
  rem Started again in the same window: no new browser tab, and the port may need a moment.
  set OFFICE_OPEN=0
  set OFFICE_RESTARTED=1
  goto run
)
if errorlevel 1 pause
