@echo off
rem Codex SessionStart hook: print MemoryKit resume context to stdout.
rem --best-effort keeps a broken DB from blocking the session.
setlocal
for %%I in ("%~dp0..") do set "MK_ROOT=%%~fI"
set "NODE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE%" set "NODE=node"
"%NODE%" "%MK_ROOT%\packages\cli\src\index.mjs" resume --db "%MK_ROOT%\data\memory.db" --omit-if-empty --best-effort
exit /b 0
