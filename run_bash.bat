@echo off
chcp 65001 >nul
cd /d "%~dp0"
set "CHERE_INVOKING=1"
set "MSYSTEM=MINGW64"

set "SCRIPT_FILE=bundle.sh"

set "GIT_BASH="
if exist "%ProgramFiles%\Git\bin\bash.exe" set "GIT_BASH=%ProgramFiles%\Git\bin\bash.exe"
if not defined GIT_BASH if exist "%ProgramFiles(x86)%\Git\bin\bash.exe" set "GIT_BASH=%ProgramFiles(x86)%\Git\bin\bash.exe"
if not defined GIT_BASH if exist "%LocalAppData%\Programs\Git\bin\bash.exe" set "GIT_BASH=%LocalAppData%\Programs\Git\bin\bash.exe"

if not defined GIT_BASH (
    echo [ERROR] Git Bash not found.
    pause
    exit /b 1
)

if not exist "%SCRIPT_FILE%" (
    echo [ERROR] %SCRIPT_FILE% not found in %cd%.
    pause
    exit /b 1
)

echo [1/2] Normalizing UTF-8/LF and checking Bash syntax...
"%GIT_BASH%" -lc "sed -i '1s/^\xef\xbb\xbf//; s/\r$//' %SCRIPT_FILE% && bash -n %SCRIPT_FILE%"
if %errorlevel% neq 0 (
    echo [ERROR] Bash syntax check failed. Script was NOT executed.
    pause
    exit /b 1
)

echo [2/2] Running %SCRIPT_FILE%...
echo.
"%GIT_BASH%" -lc "bash %SCRIPT_FILE%"
set "RC=%errorlevel%"
echo.
echo [DONE] Exit code: %RC%
pause

