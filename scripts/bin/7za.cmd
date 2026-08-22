@echo off
setlocal

set "REAL7ZA=%~dp0..\..\node_modules\7zip-bin\win\x64\7za.exe"
set "LOGFILE=%TEMP%\omelette-7za-%RANDOM%%RANDOM%.log"

"%REAL7ZA%" %* > "%LOGFILE%" 2>&1
set "ERR=%ERRORLEVEL%"

type "%LOGFILE%"

if not "%ERR%"=="0" (
  findstr /C:"Cannot create symbolic link" "%LOGFILE%" >nul
  if not errorlevel 1 (
    echo %* | findstr /C:"winCodeSign" >nul
    if not errorlevel 1 (
      del "%LOGFILE%" >nul 2>&1
      exit /b 0
    )
  )
)

del "%LOGFILE%" >nul 2>&1
exit /b %ERR%
