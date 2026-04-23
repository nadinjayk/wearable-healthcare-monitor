/*
  CombinedWearableCapture.ino

  Shared-bus ESP32-S3 firmware for the wearable assembly:
    - MAX30102 PPG sensor on the finger tether
    - MPU6050 IMU on the wrist breadboard

  Both sensors share the same I2C bus:
    SDA = GPIO8
    SCL = GPIO9

  Serial protocol at 115200 baud:
    PPG,timestamp_ms,ir_filtered,red_filtered
    IMU,timestamp_ms,ax,ay,az,gx,gy,gz,svm
    # EVENT: free-fall candidate (svm=...)
    # EVENT: impact after free-fall - duration=... ms, peak_svm=...

  Notes:
    - The MAX30102 path keeps the validated FIFO + DC-removal pipeline.
    - The MPU6050 path keeps the validated 50 Hz stream + inline fall events.
    - Tagged records let the future combined app parse both streams cleanly
      without forcing one sensor into the other's sample rate.
*/

#include <Wire.h>
#include <math.h>
#include "MAX30105.h"

// Shared I2C bus --------------------------------------------------------------

constexpr uint8_t SDA_PIN = 8;
constexpr uint8_t SCL_PIN = 9;
constexpr uint32_t I2C_CLOCK_HZ = 400000;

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
int ppg_warmup_count = 0;
bool ppg_finger_present = false;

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

void resetPpgState() {
  ir_prev_raw = 0.0f;
  ir_prev_filtered = 0.0f;
  red_prev_raw = 0.0f;
  red_prev_filtered = 0.0f;
  ppg_warmup_count = 0;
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
  bool sensor_found = false;
  for (int attempt = 1; attempt <= 5; attempt++) {
    Serial.print("Initializing MAX30102 (attempt ");
    Serial.print(attempt);
    Serial.print("/5)... ");

    if (particleSensor.begin(Wire, I2C_SPEED_FAST, MAX30102_ADDR)) {
      Serial.println("OK!");
      sensor_found = true;
      break;
    }

    Serial.println("not found, retrying...");
    delay(500);
  }

  if (!sensor_found) {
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
  ppg_finger_present = false;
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

void emitPpgSample(unsigned long timestamp_ms, int ir_filtered, int red_filtered) {
  Serial.print("PPG,");
  Serial.print(timestamp_ms);
  Serial.print(',');
  Serial.print(ir_filtered);
  Serial.print(',');
  Serial.println(red_filtered);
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
  Serial.print("IMU,");
  Serial.print(timestamp_ms);
  Serial.print(',');
  Serial.print(ax, 3);
  Serial.print(',');
  Serial.print(ay, 3);
  Serial.print(',');
  Serial.print(az, 3);
  Serial.print(',');
  Serial.print(gx, 2);
  Serial.print(',');
  Serial.print(gy, 2);
  Serial.print(',');
  Serial.print(gz, 2);
  Serial.print(',');
  Serial.println(svm, 3);
}

void processPpgSamples() {
  particleSensor.check();

  while (particleSensor.available()) {
    uint32_t ir_raw = particleSensor.getIR();
    uint32_t red_raw = particleSensor.getRed();

    if (ir_raw < FINGER_THRESHOLD) {
      if (ppg_finger_present) {
        Serial.println("# STATUS: PPG finger lost");
      }
      ppg_finger_present = false;
      resetPpgState();
      particleSensor.nextSample();
      continue;
    }

    if (!ppg_finger_present) {
      Serial.println("# STATUS: PPG finger detected");
      ppg_finger_present = true;
    }

    float ir_raw_f = (float)ir_raw;
    float ir_filtered = PPG_FILTER_ALPHA * (ir_prev_filtered + ir_raw_f - ir_prev_raw);
    ir_prev_raw = ir_raw_f;
    ir_prev_filtered = ir_filtered;

    float red_raw_f = (float)red_raw;
    float red_filtered = PPG_FILTER_ALPHA * (red_prev_filtered + red_raw_f - red_prev_raw);
    red_prev_raw = red_raw_f;
    red_prev_filtered = red_filtered;

    ppg_warmup_count++;
    if (ppg_warmup_count <= WARMUP_SAMPLES) {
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
    Serial.print("# EVENT: free-fall candidate (svm=");
    Serial.print(svm, 3);
    Serial.println(")");
  } else if (ff_active) {
    if (svm > IMPACT_THRESHOLD_G) {
      unsigned long duration_ms = now_ms - ff_start_ms;
      Serial.print("# EVENT: impact after free-fall - duration=");
      Serial.print(duration_ms);
      Serial.print(" ms, peak_svm=");
      Serial.println(svm, 3);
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
  Serial.println("# Combined wearable firmware");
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

  Serial.println("# Sensors ready: MAX30102 + MPU6050 on shared I2C bus");
}

// Loop ------------------------------------------------------------------------

void loop() {
  static unsigned long next_imu_sample_ms = 0;

  processPpgSamples();

  unsigned long now = millis();
  if (next_imu_sample_ms == 0) {
    next_imu_sample_ms = now;
  }

  if ((long)(now - next_imu_sample_ms) >= 0) {
    next_imu_sample_ms += IMU_SAMPLE_PERIOD_MS;
    processImuSample(now);
  }
}
