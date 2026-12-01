@echo off
rem SDR-1 task wrapper: one supervised read-only refresh cycle.
rem Usage: run-sdr1-refresh.cmd "<node.exe>" "<absolute World State db path>" ["<Calendar/Gmail credentials dir>"] ["<state dir>" "<moodle.env>"]
rem The optional third argument points at the directory that holds google-calendar.env and
rem gmail-readonly.env (read in place, never copied).
rem Optional fourth and fifth arguments (release-folder layout): an absolute SDR-1 state
rem directory and an absolute Moodle env file, so that nothing is written inside a release.
rem Without them the dev-clone layout is kept: data\sdr1-refresh and data\credentials\moodle.env here.
rem Optional sixth argument (#181, off unless given): an absolute publication root, passed as
rem --generation-publication-root; it needs the release layout (fourth and fifth arguments).
rem read_only/network=true is set for THIS process only; the owner's shell stays halt/false.
setlocal EnableExtensions DisableDelayedExpansion
if "%~1"=="" exit /b 64
if "%~2"=="" exit /b 64
cd /d "%~dp0..\.." || exit /b 65
set "JARVIS_OPERATION_MODE=read_only"
set "JARVIS_ALLOW_NETWORK=true"
set "JARVIS_DB_PATH=%~2"
set "STATE=data\sdr1-refresh"
set "MOODLE_ENV=data\credentials\moodle.env"
if not "%~4"=="" if "%~5"=="" exit /b 64
if not "%~4"=="" set "STATE=%~4"
if not "%~4"=="" set "MOODLE_ENV=%~5"
set "PUBARG="
if not "%~6"=="" if "%~4"=="" exit /b 64
if not "%~6"=="" set PUBARG=--generation-publication-root "%~6"
if not exist "%STATE%" mkdir "%STATE%" || exit /b 66
if "%~3"=="" (
  "%~1" "jarvis-core\src\cli\run-sdr1-supervised-refresh.js" --apply-read-only-refresh --state-dir "%STATE%" --moodle-env "%MOODLE_ENV%" %PUBARG% 1>"%STATE%\last-stdout.json" 2>"%STATE%\last-stderr.log"
) else (
  "%~1" "jarvis-core\src\cli\run-sdr1-supervised-refresh.js" --apply-read-only-refresh --state-dir "%STATE%" --moodle-env "%MOODLE_ENV%" --calendar-env "%~3\google-calendar.env" --gmail-env "%~3\gmail-readonly.env" %PUBARG% 1>"%STATE%\last-stdout.json" 2>"%STATE%\last-stderr.log"
)
exit /b %ERRORLEVEL%
