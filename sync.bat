@echo off
chcp 65001 >nul
setlocal EnableExtensions EnableDelayedExpansion

cd /d "%~dp0"

where git >nul 2>&1
if not %ERRORLEVEL%==0 (
    echo [Error] git not found in PATH.
    pause
    exit /b 1
)

if not exist "%~dp0.git" (
    echo [Error] Current folder is not a Git repository. Please run git init and add a remote first.
    pause
    exit /b 1
)

git add -A
git diff --cached --quiet
if %ERRORLEVEL%==0 (
    echo [Git] No local changes to commit. Pulling latest from remote...
    git pull --rebase --autostash
    pause
    exit /b 0
)

for /f "delims=" %%i in ('powershell -NoProfile -Command "Get-Date -Format 'yyyy-MM-dd HH:mm'"') do set "NOW_TS=%%i"
if not defined NOW_TS set "NOW_TS=sync"

echo [Git] Committing local changes (!NOW_TS!)...
git commit -m "chore: sync work-tracker !NOW_TS!"
if not %ERRORLEVEL%==0 (
    echo [Error] git commit failed.
    pause
    exit /b 1
)

echo [Git] Pulling remote updates before push...
git pull --rebase --autostash
if not %ERRORLEVEL%==0 (
    echo [Error] git pull --rebase failed. Please resolve conflicts manually.
    pause
    exit /b 1
)

echo [Git] Pushing to remote...
git push
if not %ERRORLEVEL%==0 (
    echo [Error] git push failed. Check your Git credentials or network.
    pause
    exit /b 1
)

echo [Git] Sync completed successfully!
timeout /t 2 >nul
endlocal
