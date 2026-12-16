@echo off
chcp 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion

cd /d "%~dp0"

REM 启动前自动从 Git 拉取最新代码与数据（仅在已配置 Git 远程仓库时执行）
where git >nul 2>&1
if %ERRORLEVEL%==0 (
    if exist "%~dp0.git" (
        git remote | findstr /r "." >nul 2>&1
        if !ERRORLEVEL!==0 (
            echo [Git] Pulling latest changes...
            git pull --rebase --autostash
            if not !ERRORLEVEL!==0 (
                echo [Warn] git pull failed or encountered a conflict. Continuing to start local server...
            )
        )
    )
)

set "PYTHON_CMD="
where py >nul 2>&1
if %ERRORLEVEL%==0 (
    py -3 --version >nul 2>&1
    if %ERRORLEVEL%==0 set "PYTHON_CMD=py -3"
)
if not defined PYTHON_CMD (
    where python >nul 2>&1
    if %ERRORLEVEL%==0 set "PYTHON_CMD=python"
)
if not defined PYTHON_CMD (
    where python3 >nul 2>&1
    if %ERRORLEVEL%==0 set "PYTHON_CMD=python3"
)

if not defined PYTHON_CMD (
    echo [Error] Python 3 not found. Please install Python 3 and add it to PATH.
    pause
    exit /b 1
)

echo Starting Work Tracker local server...
%PYTHON_CMD% "%~dp0server.py" --open-browser
if not %ERRORLEVEL%==0 (
    echo.
    echo [Error] Server exited with code %ERRORLEVEL%.
    pause
)
endlocal
