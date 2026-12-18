@echo off
chcp 65001 >nul
cd /d "%~dp0"

where python >nul 2>nul
if %errorlevel%==0 (
    python "%~dp0unpack.py"
) else (
    where py >nul 2>nul
    if %errorlevel%==0 (
        py "%~dp0unpack.py"
    ) else (
        echo [ERROR] Python not found in PATH.
    )
)

echo.
pause
