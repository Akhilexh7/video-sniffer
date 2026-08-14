@echo off
setlocal

where node >nul 2>nul
if %ERRORLEVEL% NEQ 0 (
  for %%I in ("C:\Program Files\nodejs\node.exe" "C:\Program Files (x86)\nodejs\node.exe") do (
    if exist "%%~I" (
      set "NODE_EXE=%%~I"
      goto :found_node
    )
  )

  echo [Backend] Node.js was not found on PATH. Install Node.js and make sure it is available in PATH.
  exit /b 1
)

:found_node
if defined NODE_EXE (
  "%NODE_EXE%" "%~dp0server.js" %*
) else (
  node "%~dp0server.js" %*
)
