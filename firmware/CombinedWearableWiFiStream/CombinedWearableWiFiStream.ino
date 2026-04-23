/*
  CombinedWearableWiFiStream.ino

  Wireless ESP32-S3 firmware for the combined wearable:
    - MAX30102 PPG sensor on the finger tether
    - MPU6050 IMU on the wrist breadboard
    - Wi-Fi STA connection to the PC hotspot / LAN
    - Plain TCP line stream to the PC backend on port 8766

  The PC backend parses the same tagged lines used by the wired build:
    PPG,timestamp_ms,ir_filtered,red_filtered
    IMU,timestamp_ms,ax,ay,az,gx,gy,gz,svm
    # EVENT: ...
    # STATUS: ...

  Keep the USB cable connected for the first flashing and Wi-Fi bring-up so
  the Serial Monitor can show join / reconnect progress. After wireless
  streaming is stable, the board can be powered from the power bank only.
*/

#include <Wire.h>
#include <WiFi.h>
#include <math.h>
#include <string.h>
#include "MAX30105.h"

// Shared I2C bus --------------------------------------------------------------

constexpr uint8_t SDA_PIN = 8;
constexpr uint8_t SCL_PIN = 9;
constexpr uint32_t I2C_CLOCK_HZ = 400000;

// Wi-Fi / TCP stream ----------------------------------------------------------

const char *WIFI_SSID = "YOUR_WIFI_SSID";
const char *WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
constexpr uint8_t BACKEND_IP_0 = 192;
constexpr uint8_t BACKEND_IP_1 = 168;
constexpr uint8_t BACKEND_IP_2 = 1;
constexpr uint8_t BACKEND_IP_3 = 100;
const IPAddress BACKEND_IP(BACKEND_IP_0, BACKEND_IP_1, BACKEND_IP_2, BACKEND_IP_3);
constexpr uint16_t BACKEND_PORT = 8766;
constexpr unsigned long WIFI_RETRY_MS = 5000;
constexpr unsigned long TCP_RETRY_MS = 2000;
constexpr unsigned long WIFI_STARTUP_WAIT_MS = 15000;

WiFiClient streamClient;
unsigned long lastWifiRetryMs = 0;
unsigned long lastTcpRetryMs = 0;
bool wifiWasConnected = false;
bool tcpWasConnected = false;

// MAX30102 configuration ------------------------------------------------------

MAX30105 particleSensor;

constexpr uint8_t MAX30102_ADDR = 0x57;
constexpr uint8_t LED_BRIGHTNESS = 60;
constexpr uint8_t SAMPLE_AVERAGE = 4;
constexpr uint8_t LED_MODE = 2;
constexpr uint16_t PPG_SAMPLE_RATE = 100;
constexpr uint16_t PULSE_WIDTH = 411;
constexpr uint16_t ADC_RANGE = 4096;
constexpr uint32_t FINGER_THRESHOLD = 50000;
constexpr int WARMUP_SAMPLES = 20;
constexpr float PPG_FILTER_ALPHA = 0.80f;

float ir_prev_raw = 0.0f;
float ir_prev_filtered = 0.0f;
float red_prev_raw = 0.0f;
float red_prev_filtered = 0.0f;
int ppgWarmupCount = 0;
bool ppgFingerPresent = false;

// MPU6050 configuration -------------------------------------------------------

constexpr uint8_t MPU_ADDR = 0x68;

constexpr uint8_t REG_SMPLRT_DIV = 0x19;
constexpr uint8_t REG_CONFIG = 0x1A;
constexpr uint8_t REG_GYRO_CONFIG = 0x1B;
constexpr uint8_t REG_ACCEL_CONFIG = 0x1C;
constexpr uint8_t REG_ACCEL_XOUT_H = 0x3B;
constexpr uint8_t REG_PWR_MGMT_1 = 0x6B;
constexpr uint8_t REG_WHO_AM_I = 0x75;

constexpr float ACCEL_LSB_PER_G = 4096.0f;
constexpr float GYRO_LSB_PER_DPS = 65.5f;
constexpr unsigned long IMU_SAMPLE_PERIOD_MS = 20;

constexpr float FF_THRESHOLD_G = 0.5f;
constexpr float IMPACT_THRESHOLD_G = 2.5f;
constexpr unsigned long FF_WINDOW_MS = 1000;

bool ff_active = false;
unsigned long ff_start_ms = 0;

// Helpers ---------------------------------------------------------------------

bool hasPlaceholderWifiConfig() {
  return strcmp(WIFI_SSID, "YOUR_WIFI_SSID") == 0 ||
         strcmp(WIFI_PASSWORD, "YOUR_WIFI_PASSWORD") == 0 ||
         (BACKEND_IP_0 == 192 && BACKEND_IP_1 == 168 && BACKEND_IP_2 == 1 && BACKEND_IP_3 == 100);
}

void emitLine(const char *line) {
  Serial.println(line);
  if (streamClient.connected()) {
    streamClient.println(line);
  }
}

void emitStatus(const char *line) {
  emitLine(line);
}

void resetPpgState() {
  ir_prev_raw = 0.0f;
  ir_prev_filtered = 0.0f;
  red_prev_raw = 0.0f;
  red_prev_filtered = 0.0f;
  ppgWarmupCount = 0;
}

void writeMpuReg(uint8_t reg, uint8_t val) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(reg);
  Wire.write(val);
  Wire.endTransmission();
}

uint8_t readMpuReg(uint8_t reg) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(reg);
  Wire.endTransmission(false);
  Wire.requestFrom(MPU_ADDR, (uint8_t)1);
  if (!Wire.available()) {
    return 0xFF;
  }
  return Wire.read();
}

bool readMpuRaw(
  int16_t &ax,
  int16_t &ay,
  int16_t &az,
  int16_t &gx,
  int16_t &gy,
  int16_t &gz
) {
  Wire.beginTransmission(MPU_ADDR);
  Wire.write(REG_ACCEL_XOUT_H);
  if (Wire.endTransmission(false) != 0) {
    return false;
  }

  uint8_t requested = Wire.requestFrom(MPU_ADDR, (uint8_t)14);
  if (requested != 14 || Wire.available() < 14) {
    return false;
  }

  ax = (Wire.read() << 8) | Wire.read();
  ay = (Wire.read() << 8) | Wire.read();
  az = (Wire.read() << 8) | Wire.read();
  (void)((Wire.read() << 8) | Wire.read());
  gx = (Wire.read() << 8) | Wire.read();
  gy = (Wire.read() << 8) | Wire.read();
  gz = (Wire.read() << 8) | Wire.read();
  return true;
}

bool initMax30102() {
  bool sensorFound = false;
  for (int attempt = 1; attempt <= 5; attempt++) {
    Serial.print("Initializing MAX30102 (attempt ");
    Serial.print(attempt);
    Serial.print("/5)... ");

    if (particleSensor.begin(Wire, I2C_SPEED_FAST, MAX30102_ADDR)) {
      Serial.println("OK!");
      sensorFound = true;
      break;
    }

    Serial.println("not found, retrying...");
    delay(500);
  }

  if (!sensorFound) {
    return false;
  }

  particleSensor.setup(
    LED_BRIGHTNESS,
    SAMPLE_AVERAGE,
    LED_MODE,
    PPG_SAMPLE_RATE,
    PULSE_WIDTH,
    ADC_RANGE
  );
  particleSensor.clearFIFO();
  resetPpgState();
  ppgFingerPresent = false;
  return true;
}

bool initMpu6050() {
  uint8_t who = 0;
  bool found = false;

  for (int attempt = 1; attempt <= 5; attempt++) {
    Serial.print("Probing MPU6050 (attempt ");
    Serial.print(attempt);
    Serial.print("/5)... ");

    who = readMpuReg(REG_WHO_AM_I);
    Serial.print("WHO_AM_I = 0x");
    Serial.print(who, HEX);

    if (who != 0x00 && who != 0xFF) {
      if (who == 0x68) {
        Serial.println(" - genuine MPU6050. OK!");
      } else {
        Serial.println(" - non-standard ID (likely a clone). Proceeding anyway.");
      }
      found = true;
      break;
    }

    Serial.println(" - no device on bus, retrying...");
    delay(500);
  }

  if (!found) {
    return false;
  }

  writeMpuReg(REG_PWR_MGMT_1, 0x01);
  delay(10);
  writeMpuReg(REG_CONFIG, 0x03);
  writeMpuReg(REG_SMPLRT_DIV, 19);
  writeMpuReg(REG_GYRO_CONFIG, 0x08);
  writeMpuReg(REG_ACCEL_CONFIG, 0x10);
  delay(50);

  return true;
}

void beginWifiConnection() {
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  lastWifiRetryMs = millis();
}

void handleWifi() {
  wl_status_t wifiStatus = WiFi.status();

  if (wifiStatus == WL_CONNECTED) {
    if (!wifiWasConnected) {
      wifiWasConnected = true;
      char statusLine[96];
      IPAddress localIp = WiFi.localIP();
      snprintf(
        statusLine,
        sizeof(statusLine),
        "# STATUS: WiFi connected (%u.%u.%u.%u)",
        localIp[0],
        localIp[1],
        localIp[2],
        localIp[3]
      );
      emitStatus(statusLine);
    }
  } else {
    if (wifiWasConnected) {
      wifiWasConnected = false;
      emitStatus("# STATUS: WiFi disconnected");
    }

    if (streamClient.connected()) {
      streamClient.stop();
    }
    tcpWasConnected = false;

    unsigned long now = millis();
    if (lastWifiRetryMs == 0 || now - lastWifiRetryMs >= WIFI_RETRY_MS) {
      emitStatus("# STATUS: WiFi reconnecting");
      WiFi.disconnect();
      beginWifiConnection();
    }
    return;
  }

  if (streamClient.connected()) {
    if (!tcpWasConnected) {
      tcpWasConnected = true;
      emitStatus("# STATUS: TCP stream connected");
    }
    return;
  }

  if (tcpWasConnected) {
    tcpWasConnected = false;
    emitStatus("# STATUS: TCP stream disconnected");
  }

  unsigned long now = millis();
  if (lastTcpRetryMs == 0 || now - lastTcpRetryMs >= TCP_RETRY_MS) {
    lastTcpRetryMs = now;
    if (streamClient.connect(BACKEND_IP, BACKEND_PORT)) {
      streamClient.setNoDelay(true);
      tcpWasConnected = true;
      emitStatus("# STATUS: TCP stream connected");
    }
  }
}

void emitPpgSample(unsigned long timestamp_ms, int ir_filtered, int red_filtered) {
  char line[64];
  snprintf(line, sizeof(line), "PPG,%lu,%d,%d", timestamp_ms, ir_filtered, red_filtered);
  emitLine(line);
}

void emitImuSample(
  unsigned long timestamp_ms,
  float ax,
  float ay,
  float az,
  float gx,
  float gy,
  float gz,
  float svm
) {
  char line[128];
  snprintf(
    line,
    sizeof(line),
    "IMU,%lu,%.3f,%.3f,%.3f,%.2f,%.2f,%.2f,%.3f",
    timestamp_ms,
    ax,
    ay,
    az,
    gx,
    gy,
    gz,
    svm
  );
  emitLine(line);
}

void emitFreefallEvent(float svm) {
  char line[80];
  snprintf(line, sizeof(line), "# EVENT: free-fall candidate (svm=%.3f)", svm);
  emitLine(line);
}

void emitImpactEvent(unsigned long duration_ms, float svm) {
  char line[112];
  snprintf(
    line,
    sizeof(line),
    "# EVENT: impact after free-fall - duration=%lu ms, peak_svm=%.3f",
    duration_ms,
    svm
  );
  emitLine(line);
}

void processPpgSamples() {
  particleSensor.check();

  while (particleSensor.available()) {
    uint32_t ir_raw = particleSensor.getIR();
    uint32_t red_raw = particleSensor.getRed();

    if (ir_raw < FINGER_THRESHOLD) {
      if (ppgFingerPresent) {
        emitStatus("# STATUS: PPG finger lost");
      }
      ppgFingerPresent = false;
      resetPpgState();
      particleSensor.nextSample();
      continue;
    }

    if (!ppgFingerPresent) {
      emitStatus("# STATUS: PPG finger detected");
      ppgFingerPresent = true;
    }

    float ir_raw_f = (float)ir_raw;
    float ir_filtered = PPG_FILTER_ALPHA * (ir_prev_filtered + ir_raw_f - ir_prev_raw);
    ir_prev_raw = ir_raw_f;
    ir_prev_filtered = ir_filtered;

    float red_raw_f = (float)red_raw;
    float red_filtered = PPG_FILTER_ALPHA * (red_prev_filtered + red_raw_f - red_prev_raw);
    red_prev_raw = red_raw_f;
    red_prev_filtered = red_filtered;

    ppgWarmupCount++;
    if (ppgWarmupCount <= WARMUP_SAMPLES) {
      particleSensor.nextSample();
      continue;
    }

    emitPpgSample(millis(), (int)ir_filtered, (int)red_filtered);
    particleSensor.nextSample();
  }
}

void processImuSample(unsigned long now_ms) {
  int16_t rax = 0;
  int16_t ray = 0;
  int16_t raz = 0;
  int16_t rgx = 0;
  int16_t rgy = 0;
  int16_t rgz = 0;

  if (!readMpuRaw(rax, ray, raz, rgx, rgy, rgz)) {
    return;
  }

  float ax = rax / ACCEL_LSB_PER_G;
  float ay = ray / ACCEL_LSB_PER_G;
  float az = raz / ACCEL_LSB_PER_G;
  float gx = rgx / GYRO_LSB_PER_DPS;
  float gy = rgy / GYRO_LSB_PER_DPS;
  float gz = rgz / GYRO_LSB_PER_DPS;
  float svm = sqrtf(ax * ax + ay * ay + az * az);

  if (!ff_active && svm < FF_THRESHOLD_G) {
    ff_active = true;
    ff_start_ms = now_ms;
    emitFreefallEvent(svm);
  } else if (ff_active) {
    if (svm > IMPACT_THRESHOLD_G) {
      unsigned long duration_ms = now_ms - ff_start_ms;
      emitImpactEvent(duration_ms, svm);
      ff_active = false;
    } else if (now_ms - ff_start_ms > FF_WINDOW_MS) {
      ff_active = false;
    }
  }

  emitImuSample(now_ms, ax, ay, az, gx, gy, gz, svm);
}

// Setup -----------------------------------------------------------------------

void setup() {
  Serial.begin(115200);
  while (!Serial) {
    delay(10);
  }

  Wire.begin(SDA_PIN, SCL_PIN);
  Wire.setClock(I2C_CLOCK_HZ);
  delay(100);

  Serial.println();
  Serial.println("# Combined wearable Wi-Fi firmware");
  Serial.println("# PPG CSV: PPG,timestamp_ms,ir_filtered,red_filtered");
  Serial.println("# IMU CSV: IMU,timestamp_ms,ax,ay,az,gx,gy,gz,svm");

  if (!initMax30102()) {
    Serial.println("ERROR: MAX30102 not found after 5 attempts. Check wiring.");
    while (1) {
      delay(1000);
    }
  }

  if (!initMpu6050()) {
    Serial.println("ERROR: nothing answering at 0x68. Check MPU6050 wiring / AD0.");
    while (1) {
      delay(1000);
    }
  }

  if (hasPlaceholderWifiConfig()) {
    emitStatus("# STATUS: Update WIFI_SSID, WIFI_PASSWORD, and BACKEND_IP before flashing.");
    while (1) {
      delay(1000);
    }
  }

  emitStatus("# STATUS: Sensors ready: MAX30102 + MPU6050");
  emitStatus("# STATUS: Starting WiFi");
  beginWifiConnection();

  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < WIFI_STARTUP_WAIT_MS) {
    delay(250);
  }
  handleWifi();
}

// Loop ------------------------------------------------------------------------

void loop() {
  static unsigned long nextImuSampleMs = 0;

  handleWifi();
  processPpgSamples();

  unsigned long now = millis();
  if (nextImuSampleMs == 0) {
    nextImuSampleMs = now;
  }

  if ((long)(now - nextImuSampleMs) >= 0) {
    nextImuSampleMs += IMU_SAMPLE_PERIOD_MS;
    processImuSample(now);
  }
}
