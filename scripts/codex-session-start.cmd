@echo off
rem Codex SessionStart hook: record session.start and print MemoryKit resume.
rem --best-effort keeps a broken DB from blocking the session.
setlocal
for %%I in ("%~dp0..") do set "MK_ROOT=%%~fI"
set "NODE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE%" set "NODE=node"
if not defined MEMORYKIT_DAEMON set "MEMORYKIT_DAEMON=auto"
"%NODE%" "%MK_ROOT%\packages\cli\src\index.mjs" codex-session-start --db "%MK_ROOT%\data\memory.db" --omit-if-empty --best-effort
exit /b 0
