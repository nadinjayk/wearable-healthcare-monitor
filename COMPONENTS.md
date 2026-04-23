# Components

## Main Hardware

| Component | Role |
|---|---|
| ESP32-S3 dev board | Sensor acquisition, wired serial streaming, and Wi-Fi streaming |
| MAX30102 | PPG capture for pulse waveform and heart-rate-related inference |
| MPU6050 | Acceleration and gyroscope data for motion monitoring and fall events |

## Wiring

### MAX30102 to ESP32-S3

| MAX30102 | ESP32-S3 |
|---|---|
| VIN | 3V3 |
| SDA | GPIO8 |
| SCL | GPIO9 |
| GND | GND |

### MPU6050 to ESP32-S3

| MPU6050 | ESP32-S3 |
|---|---|
| VCC | 3V3 |
| SDA | GPIO8 |
| SCL | GPIO9 |
| GND | GND |
| AD0 | GND |

## Software Stack

| Part | Tools |
|---|---|
| Frontend | React 18, Vite |
| Backend | FastAPI, Uvicorn, NumPy, pandas, SciPy, scikit-learn, XGBoost, pyserial |
| Firmware | Arduino framework, `Wire`, `WiFi`, `MAX30105` / SparkFun MAX3010x library |

## Firmware Included

- `CombinedWearableCapture`: wired USB serial stream
- `CombinedWearableWiFiStream`: Wi-Fi TCP stream to the PC backend
