@echo off
setlocal

set "ROOT_DIR=%~dp0"
set "BACKEND_DIR=%ROOT_DIR%display\backend"
set "FRONTEND_DIR=%ROOT_DIR%display\frontend"
set "BACKEND_PORT="
set "FRONTEND_PORT="

if not exist "%BACKEND_DIR%\app.py" (
  echo Backend app not found at:
  echo   %BACKEND_DIR%\app.py
  pause
  exit /b 1
)

if not exist "%FRONTEND_DIR%\package.json" (
  echo Frontend app not found at:
  echo   %FRONTEND_DIR%\package.json
  pause
  exit /b 1
)

where python >nul 2>nul
if errorlevel 1 (
  echo Python was not found in PATH.
  echo Install Python or add it to PATH, then try again.
  pause
  exit /b 1
)

where npm >nul 2>nul
if errorlevel 1 (
  echo npm was not found in PATH.
  echo Install Node.js or add it to PATH, then try again.
  pause
  exit /b 1
)

for /f %%P in ('powershell -NoProfile -Command "$l=[System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback,0); $l.Start(); $p=$l.LocalEndpoint.Port; $l.Stop(); Write-Output $p"') do set "BACKEND_PORT=%%P"
for /f %%P in ('powershell -NoProfile -Command "$l=[System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback,0); $l.Start(); $p=$l.LocalEndpoint.Port; $l.Stop(); Write-Output $p"') do set "FRONTEND_PORT=%%P"

if not defined BACKEND_PORT (
  echo Could not allocate a backend port.
  pause
  exit /b 1
)

if not defined FRONTEND_PORT (
  echo Could not allocate a frontend port.
  pause
  exit /b 1
)

echo Starting Wearable Display backend...
start "Wearable Display Backend" /D "%BACKEND_DIR%" cmd /k python -m uvicorn app:app --host 0.0.0.0 --port %BACKEND_PORT%

timeout /t 2 /nobreak >nul

if not exist "%FRONTEND_DIR%\node_modules" (
  echo Frontend dependencies not found. Running npm install first...
  call npm --prefix "%FRONTEND_DIR%" install
  if errorlevel 1 (
    echo npm install failed.
    pause
    exit /b 1
  )
)

(
  echo VITE_API_BASE=http://127.0.0.1:%BACKEND_PORT%
) > "%FRONTEND_DIR%\.env.local"

echo Starting Wearable Display frontend...
start "Wearable Display Frontend" /D "%FRONTEND_DIR%" cmd /k npm run dev -- --host 127.0.0.1 --port %FRONTEND_PORT%

timeout /t 4 /nobreak >nul
start "" "http://127.0.0.1:%FRONTEND_PORT%"

echo.
echo Wearable Display is launching:
echo   Backend  - http://127.0.0.1:%BACKEND_PORT%/api/health
echo   Wi-Fi TCP stream listener - port 8766 on this PC's LAN IP
echo   Frontend - http://127.0.0.1:%FRONTEND_PORT%
echo.
echo You can close this window after the other two have started.
pause
