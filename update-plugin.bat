@echo off
setlocal enabledelayedexpansion
title Mount Olympus - Update Stream Deck Plugin
color 0B

REM ============================================================================
REM  Installs or updates the Mount Olympus Stream Deck plugin.
REM
REM  Run this BEFORE launching the Stream Deck app, before each stream.
REM
REM  It downloads a ready-built plugin (about 200 KB) that GitHub Actions builds
REM  automatically from the latest code. Nothing else is needed on this PC - no
REM  git, no Node, no copy of the project.
REM
REM  curl.exe and tar.exe are both built into Windows 10 (1803+) and Windows 11.
REM  See the elgato-plugin-plan.md in the MOB-Composite repo, section E4.
REM ============================================================================

set "URL=https://github.com/aakselrod85/MOB-Elgato-Plugin/releases/download/streamdeck-latest/mount-olympus-streamdeck.zip"
set "NAME=com.saloeater.mount-olympus-system-integration.sdPlugin"
set "PLUGINS=%APPDATA%\Elgato\StreamDeck\Plugins"
set "TARGET=%PLUGINS%\%NAME%"
set "ZIP=%TEMP%\mount-olympus-streamdeck.zip"

echo.
echo   ===============================================
echo    Mount Olympus - Stream Deck plugin updater
echo   ===============================================
echo.

REM --- 1. Stream Deck must be closed: it holds the plugin's files open ---
tasklist /FI "IMAGENAME eq StreamDeck.exe" 2>nul | find /I "StreamDeck.exe" >nul
if not errorlevel 1 (
    echo   [!] The Stream Deck app is running.
    echo.
    echo       Close it completely ^(right-click its icon near the clock,
    echo       choose Quit^), then run this file again.
    echo.
    goto :fail
)

REM --- 2. Show what is installed right now ---
call :readversion "%TARGET%\manifest.json" OLD
if defined OLD (
    echo   Currently installed: version !OLD!
) else (
    echo   Not installed yet - this will install it.
)
echo.

REM --- 3. Download to a temporary file first, so a failed download cannot
REM        damage a working installation.
echo   Downloading the latest version...
if exist "%ZIP%" del /q "%ZIP%"
curl.exe -fL --retry 3 --retry-delay 2 -o "%ZIP%" "%URL%"
if errorlevel 1 (
    echo.
    echo   [!] Could not download the plugin.
    echo       Check the internet connection and try again.
    goto :fail
)

REM A truncated or empty download must never reach the Plugins folder.
for %%A in ("%ZIP%") do set "SIZE=%%~zA"
if "%SIZE%"=="" set "SIZE=0"
if %SIZE% LSS 20000 (
    echo.
    echo   [!] The download looks incomplete ^(%SIZE% bytes^). Try again;
    echo       if it keeps happening, tell Danil.
    goto :fail
)

REM --- 4. Remove the old copy.
REM        If a previous setup left a junction here, delete the LINK only -
REM        `rmdir /s` on a junction can follow it and delete the real files.
set "ISLINK="
for /f "delims=" %%i in ('dir /a:l /b "%PLUGINS%" 2^>nul ^| findstr /i /x /c:"%NAME%"') do set "ISLINK=1"

if exist "%TARGET%" (
    if defined ISLINK (
        echo   Removing the old link...
        rmdir "%TARGET%"
    ) else (
        echo   Removing the old version...
        rmdir /s /q "%TARGET%"
    )
    if exist "%TARGET%" (
        echo.
        echo   [!] Could not remove the old version. Make sure Stream Deck
        echo       is really closed, then try again.
        goto :fail
    )
)

REM --- 5. Install ---
if not exist "%PLUGINS%" mkdir "%PLUGINS%"
echo   Installing...
tar.exe -xf "%ZIP%" -C "%PLUGINS%"
if errorlevel 1 goto :extractfailed
if not exist "%TARGET%\manifest.json" goto :extractfailed
if not exist "%TARGET%\bin\plugin.js" goto :extractfailed

del /q "%ZIP%" 2>nul

call :readversion "%TARGET%\manifest.json" NEW
echo.
echo   ===============================================
echo    Done. Plugin version !NEW!
echo   ===============================================
echo.
echo   You can start the Stream Deck app now.
echo.
pause
exit /b 0

:extractfailed
echo.
echo   [!] Could not unpack the plugin. Tell Danil.
goto :fail

REM --- helper: pull "Version" out of manifest.json into the named variable ---
REM     FIRST match only. The manifest also carries "Version": "24" inside its Nodejs block;
REM     without this guard the last match wins and reports the Node version (in fact the whole
REM     malformed line) as the plugin version.
:readversion
set "%~2="
if not exist "%~1" exit /b 0
set "FOUND="
for /f "tokens=2 delims=:" %%v in ('findstr /C:"\"Version\"" "%~1"') do if not defined FOUND (
    set "FOUND=1"
    set "RAW=%%v"
    set "RAW=!RAW:"=!"
    set "RAW=!RAW:,=!"
    set "RAW=!RAW: =!"
    set "%~2=!RAW!"
)
exit /b 0

:fail
echo.
echo   ---------------------------------------------
echo    NOT updated. Nothing was broken - you can
echo    still start Stream Deck and use the version
echo    that was already installed.
echo   ---------------------------------------------
echo.
pause
exit /b 1
