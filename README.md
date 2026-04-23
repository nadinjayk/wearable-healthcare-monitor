# Wearable Healthcare Monitor

This repository contains the working project files for a wearable monitoring prototype built around an ESP32-S3, a MAX30102 PPG sensor, and an MPU6050 IMU.

The system includes:

- a React + Vite dashboard for live review
- a FastAPI backend for inference and live sensor ingestion
- trained model weights used by the running application
- wired and Wi-Fi ESP32 firmware for combined PPG and motion streaming

## Repository Structure

```text
display/
  backend/
    app.py
    live_sensor.py
    predictor.py
    requirements.txt
    models/
  frontend/
    src/
run_wearable_display.bat
firmware/
  CombinedWearableCapture/
  CombinedWearableWiFiStream/
COMPONENTS.md
```

## Features

- Live PPG waveform display
- Heart-rate estimation
- Rhythm classification from saved model weights
- Stress classification from saved model weights
- Motion telemetry from the MPU6050
- Free-fall and impact event tagging
- Two live transport paths:
  - wired USB serial
  - Wi-Fi TCP streaming

## Local Run

### Backend

```powershell
cd display\backend
python -m pip install -r requirements.txt
python -m uvicorn app:app --host 0.0.0.0 --port 8000
```

### Frontend

```powershell
cd display\frontend
npm install
$env:VITE_API_BASE='http://127.0.0.1:8000'
npm run dev
```

### Launcher

From the repository root:

```powershell
.\run_wearable_display.bat
```

The launcher starts the backend, installs frontend dependencies if needed, writes a local `.env.local`, and opens the dashboard in the browser.

## Firmware

- `firmware/CombinedWearableCapture/CombinedWearableCapture.ino`
  Wired serial firmware for the combined wearable stream.
- `firmware/CombinedWearableWiFiStream/CombinedWearableWiFiStream.ino`
  Wireless firmware that streams the same tagged records over TCP.

Before flashing the Wi-Fi firmware, replace the placeholder values for:

- `WIFI_SSID`
- `WIFI_PASSWORD`
- `BACKEND_IP`

The published sketch intentionally stops at startup until those values are set.

## Notes

- Datasets are not included in this repository.
- Reports, slides, notebooks, and local experiment files were intentionally left out.
- The committed `.pkl` files are runtime model assets used by the application.
