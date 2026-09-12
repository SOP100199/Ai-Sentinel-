#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <Wire.h>
#include <U8g2lib.h>
#include <ESP32Servo.h>
#include "driver/i2s.h"

// ============================================================
//                         WIFI
// ============================================================
const char* WIFI_SSID     = "Phoenix";
const char* WIFI_PASSWORD = "bpphcumt";

// ============================================================
//                         PINS
// ============================================================
#define OLED_SDA          21
#define OLED_SCL          22

#define TRIG_PIN          26
#define ECHO_PIN          34

#define SERVO_PIN         13

#define MOTOR_LEFT_PWM    18
#define MOTOR_RIGHT_PWM   19
#define SHIFT_LATCH       25
#define SHIFT_CLOCK       23
#define SHIFT_DATA        5
#define MOTOR_ENABLE      27

#define MOTOR1_A          2
#define MOTOR1_B          3
#define MOTOR4_A          0
#define MOTOR4_B          6

// I2S Shared
#define I2S_BCLK          32
#define I2S_LRC           33
#define I2S_DOUT          14    // MAX98357 DIN (Speaker)
#define I2S_DIN           15    // INMP441 SD  (Microphone)

// ============================================================
//                         OBJECTS
// ============================================================
U8G2_SSD1306_128X64_NONAME_F_HW_I2C oled(U8G2_R0, U8X8_PIN_NONE);
Servo scanServo;
WebServer server(80);

// ============================================================
//                         STATE
// ============================================================
enum SystemMode { MODE_GUARD, MODE_IOT, MODE_COMPANION };
enum SystemState { STATE_DISARMED, STATE_ARMED, STATE_EMERGENCY };

SystemMode  currentMode   = MODE_COMPANION;
SystemState systemState   = STATE_DISARMED;

String currentMotion = "STOP";
float  distanceCM    = 999.0;
int    motorSpeed    = 180;

bool voicePlaying  = false;
bool isListening   = false;
bool ownerDetected = false;
bool intruderDetected = false;

// ============================================================
//                         TIMERS
// ============================================================
unsigned long lastSensorUpdate = 0;
unsigned long lastOLEDUpdate   = 0;
unsigned long lastMotorCommand = 0;

const unsigned long SENSOR_INTERVAL = 100;
const unsigned long OLED_INTERVAL   = 80;
const unsigned long MOTOR_TIMEOUT   = 1500;

// ============================================================
//                         MOTOR
// ============================================================
void writeShiftRegister(uint8_t value) {
  digitalWrite(SHIFT_LATCH, LOW);
  for (int i = 7; i >= 0; i--) {
    digitalWrite(SHIFT_CLOCK, LOW);
    digitalWrite(SHIFT_DATA, (value >> i) & 0x01);
    digitalWrite(SHIFT_CLOCK, HIGH);
  }
  digitalWrite(SHIFT_LATCH, HIGH);
}

void stopMotors() {
  ledcWrite(MOTOR_LEFT_PWM, 0);
  ledcWrite(MOTOR_RIGHT_PWM, 0);
  writeShiftRegister(0);
  currentMotion = "STOP";
  lastMotorCommand = millis();
}

void moveForward() {
  if (systemState != STATE_ARMED || distanceCM < 20.0) {
    stopMotors();
    return;
  }
  uint8_t state = 0;
  bitSet(state, MOTOR1_A);
  bitSet(state, MOTOR4_A);
  writeShiftRegister(state);
  ledcWrite(MOTOR_LEFT_PWM, motorSpeed);
  ledcWrite(MOTOR_RIGHT_PWM, motorSpeed);
  currentMotion = "FORWARD";
  lastMotorCommand = millis();
}

void moveBackward() {
  if (systemState != STATE_ARMED) { stopMotors(); return; }
  uint8_t state = 0;
  bitSet(state, MOTOR1_B);
  bitSet(state, MOTOR4_B);
  writeShiftRegister(state);
  ledcWrite(MOTOR_LEFT_PWM, motorSpeed);
  ledcWrite(MOTOR_RIGHT_PWM, motorSpeed);
  currentMotion = "BACKWARD";
  lastMotorCommand = millis();
}

void turnLeft() {
  if (systemState != STATE_ARMED) { stopMotors(); return; }
  uint8_t state = 0;
  bitSet(state, MOTOR1_B);
  bitSet(state, MOTOR4_A);
  writeShiftRegister(state);
  ledcWrite(MOTOR_LEFT_PWM, motorSpeed);
  ledcWrite(MOTOR_RIGHT_PWM, motorSpeed);
  currentMotion = "LEFT";
  lastMotorCommand = millis();
}

void turnRight() {
  if (systemState != STATE_ARMED) { stopMotors(); return; }
  uint8_t state = 0;
  bitSet(state, MOTOR1_A);
  bitSet(state, MOTOR4_B);
  writeShiftRegister(state);
  ledcWrite(MOTOR_LEFT_PWM, motorSpeed);
  ledcWrite(MOTOR_RIGHT_PWM, motorSpeed);
  currentMotion = "RIGHT";
  lastMotorCommand = millis();
}

// ============================================================
//                         ULTRASONIC
// ============================================================
float readDistance() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);
  unsigned long duration = pulseIn(ECHO_PIN, HIGH, 30000);
  if (duration == 0) return 999.0;
  return duration * 0.0343 / 2.0;
}

// ============================================================
//                         I2S - SPEAKER (TX)
// ============================================================
void setupI2S_Speaker() {
  i2s_driver_uninstall(I2S_NUM_0);

  i2s_config_t config = {
    .mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_TX),
    .sample_rate = 22050,
    .bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT,
    .channel_format = I2S_CHANNEL_FMT_ONLY_LEFT,
    .communication_format = I2S_COMM_FORMAT_I2S,
    .intr_alloc_flags = ESP_INTR_FLAG_LEVEL1,
    .dma_buf_count = 8,
    .dma_buf_len = 512,
    .use_apll = false,
    .tx_desc_auto_clear = true
  };

  i2s_pin_config_t pins = {
    .bck_io_num   = I2S_BCLK,
    .ws_io_num    = I2S_LRC,
    .data_out_num = I2S_DOUT,
    .data_in_num  = I2S_PIN_NO_CHANGE
  };

  i2s_driver_install(I2S_NUM_0, &config, 0, NULL);
  i2s_set_pin(I2S_NUM_0, &pins);
  i2s_zero_dma_buffer(I2S_NUM_0);

  Serial.println("[I2S] Speaker mode ready");
}

// ============================================================
//                         I2S - MICROPHONE (RX)
// ============================================================
void setupI2S_Microphone() {
  i2s_driver_uninstall(I2S_NUM_0);

  i2s_config_t config = {
    .mode = (i2s_mode_t)(I2S_MODE_MASTER | I2S_MODE_RX),
    .sample_rate = 16000,
    .bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT,
    .channel_format = I2S_CHANNEL_FMT_ONLY_LEFT,
    .communication_format = I2S_COMM_FORMAT_I2S,
    .intr_alloc_flags = ESP_INTR_FLAG_LEVEL1,
    .dma_buf_count = 8,
    .dma_buf_len = 512,
    .use_apll = false,
    .tx_desc_auto_clear = false
  };

  i2s_pin_config_t pins = {
    .bck_io_num   = I2S_BCLK,
    .ws_io_num    = I2S_LRC,
    .data_out_num = I2S_PIN_NO_CHANGE,
    .data_in_num  = I2S_DIN
  };

  i2s_driver_install(I2S_NUM_0, &config, 0, NULL);
  i2s_set_pin(I2S_NUM_0, &pins);

  Serial.println("[I2S] Microphone mode ready");
}

// ============================================================
//                         LISTEN / SPEAK CONTROL
// ============================================================
void startListening() {
  if (voicePlaying) return;
  setupI2S_Microphone();
  isListening = true;
  Serial.println("[AUDIO] Listening started");
}

void stopListening() {
  isListening = false;
  setupI2S_Speaker();          // switch back to speaker
  Serial.println("[AUDIO] Listening stopped → Speaker ready");
}

// ============================================================
//                         OLED
// ============================================================
void drawCentered(const char* text, int y) {
  int w = oled.getStrWidth(text);
  oled.drawStr((128 - w) / 2, y, text);
}

void updateOLED() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x10_tf);

  if (currentMode == MODE_COMPANION)      drawCentered("COMPANION", 10);
  else if (currentMode == MODE_GUARD)     drawCentered("GUARD MODE", 10);
  else                                    drawCentered("IOT MODE", 10);
  oled.drawHLine(0, 12, 128);

  // Simple status for now
  if (voicePlaying) {
    drawCentered("SPEAKING", 36);
  } else if (isListening) {
    drawCentered("LISTENING", 36);
  } else {
    drawCentered(currentMotion.c_str(), 36);
  }

  // Bottom bar
  oled.drawHLine(0, 54, 128);
  if (distanceCM < 900) {
    char buf[12];
    snprintf(buf, sizeof(buf), "%.0fcm", distanceCM);
    oled.drawStr(4, 63, buf);
  }
  oled.sendBuffer();
}

// ============================================================
//                         WEB HANDLERS
// ============================================================
void handleStatus() {
  String json = "{";
  json += "\"success\":true,";
  json += "\"mode\":\"" + String(currentMode == MODE_GUARD ? "GUARD" : currentMode == MODE_IOT ? "IOT" : "COMPANION") + "\",";
  json += "\"state\":\"" + String(systemState == STATE_ARMED ? "ARMED" : systemState == STATE_EMERGENCY ? "EMERGENCY" : "DISARMED") + "\",";
  json += "\"motion\":\"" + currentMotion + "\",";
  json += "\"distance\":" + String(distanceCM, 1) + ",";
  json += "\"voicePlaying\":" + String(voicePlaying ? "true" : "false") + ",";
  json += "\"listening\":" + String(isListening ? "true" : "false");
  json += "}";
  server.send(200, "application/json", json);
}

void handleControl() {
  if (!server.hasArg("cmd")) {
    server.send(400, "text/plain", "Missing cmd");
    return;
  }

  String cmd = server.arg("cmd");
  cmd.toUpperCase();

  if      (cmd == "ARM")            systemState = STATE_ARMED;
  else if (cmd == "DISARM")        { systemState = STATE_DISARMED; stopMotors(); }
  else if (cmd == "EMERGENCY")     { systemState = STATE_EMERGENCY; stopMotors(); }
  else if (cmd == "FORWARD")       moveForward();
  else if (cmd == "REVERSE" || cmd == "BACKWARD") moveBackward();
  else if (cmd == "LEFT")          turnLeft();
  else if (cmd == "RIGHT")         turnRight();
  else if (cmd == "STOP")          stopMotors();
  else if (cmd == "MODE_GUARD")    currentMode = MODE_GUARD;
  else if (cmd == "MODE_IOT")      currentMode = MODE_IOT;
  else if (cmd == "MODE_COMPANION")currentMode = MODE_COMPANION;
  else if (cmd == "LISTEN_START")  startListening();
  else if (cmd == "LISTEN_STOP")   stopListening();

  server.send(200, "text/plain", "OK");
}

void handleSpeak() {
  // Placeholder – real audio streaming will be added later
  if (isListening) stopListening();
  voicePlaying = true;
  updateOLED();
  delay(100);
  voicePlaying = false;
  server.send(200, "text/plain", "OK");
}

// ============================================================
//                         SETUP
// ============================================================
void setup() {
  Serial.begin(115200);
  delay(500);

  Serial.println("\n==============================");
  Serial.println("  AI SENTINEL - MIC + SPEAKER");
  Serial.println("==============================");

  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  pinMode(SHIFT_LATCH, OUTPUT);
  pinMode(SHIFT_CLOCK, OUTPUT);
  pinMode(SHIFT_DATA, OUTPUT);
  pinMode(MOTOR_ENABLE, OUTPUT);
  digitalWrite(MOTOR_ENABLE, LOW);

  // OLED
  Wire.begin(OLED_SDA, OLED_SCL);
  oled.begin();
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x10_tf);
  drawCentered("AI SENTINEL", 28);
  drawCentered("STARTING...", 48);
  oled.sendBuffer();
  delay(1000);

  // Motors
  ledcAttach(MOTOR_LEFT_PWM, 1000, 8);
  ledcAttach(MOTOR_RIGHT_PWM, 1000, 8);
  stopMotors();

  // Servo
  scanServo.setPeriodHertz(50);
  scanServo.attach(SERVO_PIN, 500, 2400);
  scanServo.write(90);

  // Start in Speaker mode
  setupI2S_Speaker();

  // WiFi
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  Serial.print("Connecting WiFi");
  int tries = 0;
  while (WiFi.status() != WL_CONNECTED && tries < 30) {
    delay(400);
    Serial.print(".");
    tries++;
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("IP: ");
    Serial.println(WiFi.localIP());
  } else {
    Serial.println("WiFi Failed!");
  }

  // Routes
  server.on("/api/status", handleStatus);
  server.on("/control", handleControl);
  server.on("/api/command", handleControl);
  server.on("/speak", handleSpeak);
  server.begin();

  Serial.println("System Ready");
  updateOLED();
}

// ============================================================
//                         LOOP
// ============================================================
void loop() {
  server.handleClient();

  // Ultrasonic
  if (millis() - lastSensorUpdate >= SENSOR_INTERVAL) {
    lastSensorUpdate = millis();
    distanceCM = readDistance();

    if (systemState == STATE_ARMED && currentMotion == "FORWARD" && distanceCM < 20) {
      stopMotors();
    }
  }

  // Motor timeout
  if (currentMotion != "STOP" && millis() - lastMotorCommand > MOTOR_TIMEOUT) {
    stopMotors();
  }

  // OLED
  if (millis() - lastOLEDUpdate >= OLED_INTERVAL) {
    lastOLEDUpdate = millis();
    updateOLED();
  }

  delay(2);
}