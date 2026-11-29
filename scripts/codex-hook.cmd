@echo off
rem Codex Stop/SessionEnd hook: append a MemoryKit event, never print to stdout.
setlocal
for %%I in ("%~dp0..") do set "MK_ROOT=%%~fI"
set "NODE=C:\Program Files\nodejs\node.exe"
if not exist "%NODE%" set "NODE=node"
if not defined MEMORYKIT_DAEMON set "MEMORYKIT_DAEMON=auto"
"%NODE%" "%MK_ROOT%\packages\cli\src\index.mjs" codex-hook --db "%MK_ROOT%\data\memory.db"
exit /b 0
