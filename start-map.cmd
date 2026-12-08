@echo off
where py >nul 2>nul
if errorlevel 1 (
    python "%~dp0serve.py" --open
) else (
    py -3 "%~dp0serve.py" --open
)
if errorlevel 1 pause
