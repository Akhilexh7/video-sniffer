@echo off
setlocal enabledelayedexpansion

echo ===================================================
echo   UNV Downloader Local Backend Host Installer
echo ===================================================
echo.

set "HOST_NAME=com.unvdownloader.backend"
set "CURR_DIR=%~dp0"
set "EXT_ID=%~1"

if not defined EXT_ID (
  echo Open chrome://extensions in Chrome, copy the extension ID,
  echo then run this script again as:
  echo   install-host.bat <extension-id>
  echo.
  set /p "EXT_ID=Paste your extension ID here and press Enter: "
)

if not defined EXT_ID (
  echo.
  echo ERROR: No extension ID provided.
  echo The native messaging host must match the exact extension ID.
  echo.
  pause
  exit /b 1
)

set "EXT_ID=!EXT_ID: =!"
set "EXT_ID=!EXT_ID:chrome-extension://=!"
set "EXT_ID=!EXT_ID:/=!"

if not defined EXT_ID (
  echo.
  echo ERROR: The extension ID was empty after cleaning the value.
  echo.
  pause
  exit /b 1
)

:: Escape backslashes for JSON
set "CURR_DIR=!CURR_DIR:\=\\!"

(
  echo {
  echo   "name": "!HOST_NAME!",
  echo   "description": "UNV Downloader Local Backend Host",
  echo   "path": "!CURR_DIR!run-backend.bat",
  echo   "type": "stdio",
  echo   "allowed_origins": [
  echo     "chrome-extension://!EXT_ID!/"
  echo   ]
  echo }
) > "%~dp0com.unvdownloader.backend.json"

reg add "HKCU\Software\Google\Chrome\NativeMessagingHosts\!HOST_NAME!" /ve /d "%~dp0com.unvdownloader.backend.json" /f
reg add "HKCU\Software\Microsoft\Edge\NativeMessagingHosts\!HOST_NAME!" /ve /d "%~dp0com.unvdownloader.backend.json" /f

echo.
echo ===================================================
echo   Native Messaging Host registered successfully!
echo   Extension ID: !EXT_ID!
echo ===================================================
echo.
echo Restart Chrome/Edge, reload the unpacked extension, and try again.
echo.
pause
