/*
 * AI SENTINEL — Host ESP32
 * Continuous drive + ultrasonic scan + REAR IR safety
 *
 * Pins:
 *   IN1=5 IN2=23 IN3=25 IN4=27 ENA=18 ENB=19
 *   SERVO=13 TRIG=26 ECHO=34
 *   IR_REAR=35   (digital obstacle module, facing BACKWARD)
 */

#include <WiFi.h>
#include <WebServer.h>
#include <ESP32Servo.h>

const char* WIFI_SSID     = "Adithya";
const char* WIFI_PASSWORD = "12345678";
const char* API_KEY       = "CHANGE_THIS_SECRET";

const int IN1 = 5, IN2 = 23, IN3 = 25, IN4 = 27;
const int ENA = 18, ENB = 19;
const int SERVO_PIN = 13;
const int TRIG_PIN  = 26;
const int ECHO_PIN  = 34;
const int IR_REAR_PIN = 35;   // rear-facing IR

const int PWM_FREQ = 1000;
const int PWM_BITS = 8;

const int FWD_SPEED     = 160;
const int SLOW_SPEED    = 110;
const int TURN_SPEED    = 130;   // slightly slower turns = less diagonal slam
const int REVERSE_SPEED = 120;
const int MANUAL_SPEED  = 170;

const int STOP_CM   = 28;
const int DANGER_CM = 40;
const int GOOD_CM   = 55;
const int CREEP_CM  = 48;   // slow zone before full danger

const int ANGLE_LEFT   = 135;
const int ANGLE_CENTER = 90;
const int ANGLE_RIGHT  = 45;

const int SERVO_SETTLE_MS = 180;
const int TURN_MS         = 320;
const int REVERSE_MS      = 280;  // shorter reverse + IR watch
const int CRUISE_PING_MS  = 100;
const int IR_POLL_MS      = 40;

// true if module outputs LOW when object is near
const bool IR_ACTIVE_LOW = true;

bool LEFT_INVERT  = true;
bool RIGHT_INVERT = false;

WebServer server(80);
Servo scanServo;

enum Mode { MODE_MANUAL, MODE_AUTO };
Mode roverMode = MODE_MANUAL;

String motionState = "STOPPED";
int currentSpeed = 0;
float lastDistance = 9999;
bool lastIrBlocked = false;

enum AutoPhase {
  CRUISE,
  AVOID_STOP,
  AVOID_SERVO,
  AVOID_WAIT,
  AVOID_PING,
  AVOID_DECIDE,
  AVOID_ACT,
  AVOID_ACT_WAIT
};
AutoPhase autoPhase = CRUISE;

unsigned long phaseStart = 0;
unsigned long lastCruisePing = 0;
unsigned long lastIrPoll = 0;
int avoidStep = 0;
long dFront = 9999, dLeft = 9999, dRight = 9999;
int actKind = 0;
unsigned long actMs = 0;
bool needTurnAfterRev = false;

// -------------------- IR --------------------
// returns true if obstacle detected behind
bool irRearBlocked() {
  int v = digitalRead(IR_REAR_PIN);
  bool blocked = IR_ACTIVE_LOW ? (v == LOW) : (v == HIGH);
  lastIrBlocked = blocked;
  return blocked;
}

// -------------------- MOTORS --------------------
void stopAll() {
  digitalWrite(IN1, LOW);
  digitalWrite(IN2, LOW);
  digitalWrite(IN3, LOW);
  digitalWrite(IN4, LOW);
  ledcWrite(ENA, 0);
  ledcWrite(ENB, 0);
  motionState = "STOPPED";
  currentSpeed = 0;
}

void driveLeft(int speed) {
  int mag = constrain(abs(speed), 0, 255);
  if (mag < 40) {
    digitalWrite(IN1, LOW); digitalWrite(IN2, LOW); ledcWrite(ENA, 0);
    return;
  }
  bool fwd = (speed >= 0);
  if (LEFT_INVERT) fwd = !fwd;
  digitalWrite(IN1, fwd ? HIGH : LOW);
  digitalWrite(IN2, fwd ? LOW  : HIGH);
  ledcWrite(ENA, mag);
}

void driveRight(int speed) {
  int mag = constrain(abs(speed), 0, 255);
  if (mag < 40) {
    digitalWrite(IN3, LOW); digitalWrite(IN4, LOW); ledcWrite(ENB, 0);
    return;
  }
  bool fwd = (speed >= 0);
  if (RIGHT_INVERT) fwd = !fwd;
  digitalWrite(IN3, fwd ? HIGH : LOW);
  digitalWrite(IN4, fwd ? LOW  : HIGH);
  ledcWrite(ENB, mag);
}

void goForward(int s) {
  driveLeft(+s); driveRight(+s);
  motionState = "FORWARD"; currentSpeed = s;
}

// Reverse only if rear IR is clear
bool goReverse(int s) {
  if (irRearBlocked()) {
    stopAll();
    Serial.println("[IR] Rear blocked — reverse denied");
    return false;
  }
  driveLeft(-s); driveRight(-s);
  motionState = "REVERSE"; currentSpeed = s;
  return true;
}

void pivotLeft(int s) {
  driveLeft(-s); driveRight(+s);
  motionState = "LEFT"; currentSpeed = s;
}

void pivotRight(int s) {
  driveLeft(+s); driveRight(-s);
  motionState = "RIGHT"; currentSpeed = s;
}

// -------------------- SENSOR --------------------
long pingOnce() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(8);
  digitalWrite(TRIG_PIN, LOW);
  unsigned long us = pulseIn(ECHO_PIN, HIGH, 18000);
  if (us == 0) return 9999;
  return (long)(us / 58);
}

long pingMedian() {
  long a = pingOnce(); delayMicroseconds(2000);
  long b = pingOnce(); delayMicroseconds(2000);
  long c = pingOnce();
  if (a > b) { long t = a; a = b; b = t; }
  if (b > c) { long t = b; b = c; c = t; }
  if (a > b) { long t = a; a = b; b = t; }
  return b;
}

void servoGo(int a) {
  scanServo.write(constrain(a, 0, 180));
}

// -------------------- SAFETY WATCHDOG --------------------
// Runs every loop: if reversing and IR sees rear obstacle → STOP
void safetyWatchdog() {
  unsigned long now = millis();
  if (now - lastIrPoll < (unsigned long)IR_POLL_MS) return;
  lastIrPoll = now;

  if (motionState == "REVERSE" && irRearBlocked()) {
    stopAll();
    Serial.println("[IR] Emergency stop while reversing");
    if (roverMode == MODE_AUTO && autoPhase == AVOID_ACT_WAIT && actKind == 2) {
      // abort reverse early → go to turn decision
      needTurnAfterRev = true;
      phaseStart = 0;  // force act timeout path next tick
      actMs = 0;
    }
  }
}

// -------------------- AUTO --------------------
void autoReset() {
  stopAll();
  autoPhase = CRUISE;
  avoidStep = 0;
  needTurnAfterRev = false;
  servoGo(ANGLE_CENTER);
  lastCruisePing = 0;
  if (roverMode == MODE_AUTO) motionState = "PATROL";
}

void beginAct(int kind, unsigned long ms) {
  actKind = kind;
  actMs = ms;
  phaseStart = millis();
  autoPhase = AVOID_ACT;

  if (kind == 1) {
    goForward(FWD_SPEED);
  } else if (kind == 2) {
    if (!goReverse(REVERSE_SPEED)) {
      // cannot reverse — turn in place instead
      needTurnAfterRev = false;
      if (dLeft >= dRight) beginAct(3, TURN_MS);
      else                 beginAct(4, TURN_MS);
      return;
    }
  } else if (kind == 3) {
    pivotLeft(TURN_SPEED);
  } else if (kind == 4) {
    pivotRight(TURN_SPEED);
  } else {
    stopAll();
  }
}

void decideAvoid() {
  Serial.print("[AVOID] F=");
  Serial.print(dFront);
  Serial.print(" L=");
  Serial.print(dLeft);
  Serial.print(" R=");
  Serial.print(dRight);
  Serial.print(" IR=");
  Serial.println(irRearBlocked() ? "BLOCK" : "OK");

  // Prefer turn over reverse when rear is blocked
  bool rearBusy = irRearBlocked();

  if (dFront < STOP_CM) {
    if (rearBusy) {
      needTurnAfterRev = false;
      if (dLeft >= dRight) beginAct(3, TURN_MS + 80);
      else                 beginAct(4, TURN_MS + 80);
    } else {
      needTurnAfterRev = true;
      beginAct(2, REVERSE_MS);
    }
    return;
  }

  // Corner / diagonal bias: if one side is much tighter, turn away harder
  long sideDiff = abs(dLeft - dRight);

  if (dLeft >= dRight && dLeft > STOP_CM) {
    needTurnAfterRev = false;
    unsigned long t = (sideDiff > 20) ? (TURN_MS + 60) : TURN_MS;
    beginAct(3, t);
  } else if (dRight > STOP_CM) {
    needTurnAfterRev = false;
    unsigned long t = (sideDiff > 20) ? (TURN_MS + 60) : TURN_MS;
    beginAct(4, t);
  } else {
    if (rearBusy) {
      // boxed: small wiggle turn only
      needTurnAfterRev = false;
      beginAct(3, TURN_MS);
    } else {
      needTurnAfterRev = true;
      beginAct(2, REVERSE_MS);
    }
  }
}

void runAutonomous() {
  unsigned long now = millis();

  switch (autoPhase) {

    case CRUISE: {
      if (now - lastCruisePing >= (unsigned long)CRUISE_PING_MS) {
        lastCruisePing = now;
        long d = pingOnce();
        lastDistance = (float)d;
        dFront = d;

        if (d < DANGER_CM) {
          delayMicroseconds(1500);
          long d2 = pingOnce();
          dFront = (d + d2) / 2;
          lastDistance = (float)dFront;

          if (dFront < DANGER_CM) {
            Serial.print("[CRUISE] obstacle ");
            Serial.println(dFront);
            stopAll();
            autoPhase = AVOID_STOP;
            phaseStart = now;
            break;
          }
        }

        // Progressive slowdown reduces diagonal corner hits
        if (dFront >= GOOD_CM) {
          goForward(FWD_SPEED);
        } else if (dFront >= CREEP_CM) {
          goForward(SLOW_SPEED);
        } else if (dFront >= DANGER_CM) {
          goForward(SLOW_SPEED * 3 / 4);
        } else {
          goForward(SLOW_SPEED * 2 / 3);
        }
      } else {
        if (motionState != "FORWARD") {
          if (dFront >= GOOD_CM) goForward(FWD_SPEED);
          else goForward(SLOW_SPEED);
        }
      }
      break;
    }

    case AVOID_STOP:
      stopAll();
      avoidStep = 1;
      dLeft = dRight = 9999;
      autoPhase = AVOID_SERVO;
      break;

    case AVOID_SERVO: {
      int ang = (avoidStep == 1) ? ANGLE_LEFT : ANGLE_RIGHT;
      servoGo(ang);
      phaseStart = now;
      autoPhase = AVOID_WAIT;
      break;
    }

    case AVOID_WAIT:
      if (now - phaseStart < (unsigned long)SERVO_SETTLE_MS) return;
      autoPhase = AVOID_PING;
      break;

    case AVOID_PING: {
      long d = pingMedian();
      if (avoidStep == 1) {
        dLeft = d;
        avoidStep = 2;
        autoPhase = AVOID_SERVO;
      } else {
        dRight = d;
        servoGo(ANGLE_CENTER);
        autoPhase = AVOID_DECIDE;
      }
      break;
    }

    case AVOID_DECIDE:
      decideAvoid();
      break;

    case AVOID_ACT:
      autoPhase = AVOID_ACT_WAIT;
      break;

    case AVOID_ACT_WAIT:
      // While reversing, IR can end the act early via watchdog + actMs=0
      if (actKind == 2 && irRearBlocked()) {
        stopAll();
        needTurnAfterRev = true;
        phaseStart = now - actMs;  // expire
      }

      if (now - phaseStart < actMs) return;
      stopAll();

      if (needTurnAfterRev) {
        needTurnAfterRev = false;
        if (dLeft >= dRight) beginAct(3, TURN_MS);
        else                 beginAct(4, TURN_MS);
        return;
      }

      servoGo(ANGLE_CENTER);
      autoPhase = CRUISE;
      lastCruisePing = 0;
      motionState = "PATROL";
      break;
  }
}

// -------------------- AUTH --------------------
bool checkApiKey() {
  if (API_KEY == nullptr || strlen(API_KEY) == 0) return true;
  if (!server.hasHeader("X-API-Key")) return false;
  return server.header("X-API-Key") == String(API_KEY);
}

// -------------------- HTTP --------------------
void handleRoot() {
  server.send(200, "application/json",
              "{\"success\":true,\"service\":\"AI Sentinel Rover\"}");
}

void handleStatus() {
  if (roverMode == MODE_MANUAL) lastDistance = (float)pingOnce();

  String j = "{";
  j += "\"success\":true,";
  j += "\"mode\":\"" + String(roverMode == MODE_AUTO ? "AUTO" : "MANUAL") + "\",";
  j += "\"motion\":\"" + motionState + "\",";
  j += "\"speed\":" + String(currentSpeed) + ",";
  j += "\"distance\":" + String(lastDistance, 1) + ",";
  j += "\"ir_rear\":" + String(irRearBlocked() ? "true" : "false") + ",";
  j += "\"wifi_rssi\":" + String(WiFi.RSSI());
  j += "}";
  server.send(200, "application/json", j);
}

void handleControl() {
  if (!checkApiKey()) {
    server.send(401, "application/json",
                "{\"success\":false,\"reason\":\"unauthorized\"}");
    return;
  }

  String cmd = server.arg("cmd");
  cmd.toUpperCase();
  cmd.trim();

  int speed = MANUAL_SPEED;
  if (server.hasArg("speed")) speed = constrain(server.arg("speed").toInt(), 0, 255);

  if (cmd == "STOP" || cmd == "STOP_ALL" || cmd == "EMERGENCY") {
    roverMode = MODE_MANUAL;
    autoReset();
    stopAll();
  }
  else if (cmd == "FORWARD") {
    roverMode = MODE_MANUAL;
    autoReset();
    goForward(speed > 0 ? speed : MANUAL_SPEED);
  }
  else if (cmd == "REVERSE" || cmd == "BACKWARD") {
    roverMode = MODE_MANUAL;
    autoReset();
    if (!goReverse(speed > 0 ? speed : MANUAL_SPEED)) {
      // still return success:false style message
    }
  }
  else if (cmd == "LEFT") {
    roverMode = MODE_MANUAL;
    autoReset();
    pivotLeft(speed > 0 ? speed : TURN_SPEED);
  }
  else if (cmd == "RIGHT") {
    roverMode = MODE_MANUAL;
    autoReset();
    pivotRight(speed > 0 ? speed : TURN_SPEED);
  }
  else if (cmd == "START_PATROL" || cmd == "MODE_AUTO" || cmd == "PATROL") {
    roverMode = MODE_AUTO;
    autoReset();
    motionState = "PATROL";
    goForward(FWD_SPEED);
    Serial.println("[MODE] AUTO continuous patrol + IR rear");
  }
  else if (cmd == "STOP_PATROL" || cmd == "MODE_MANUAL") {
    roverMode = MODE_MANUAL;
    autoReset();
    stopAll();
  }
  else if (cmd == "SET_SPEED") {
    currentSpeed = speed;
    if (motionState == "FORWARD") goForward(speed);
  }
  else {
    server.send(400, "application/json",
                "{\"success\":false,\"reason\":\"unknown cmd\"}");
    return;
  }

  String j = "{";
  j += "\"success\":true,\"cmd\":\"" + cmd + "\",";
  j += "\"mode\":\"" + String(roverMode == MODE_AUTO ? "AUTO" : "MANUAL") + "\",";
  j += "\"motion\":\"" + motionState + "\",";
  j += "\"ir_rear\":" + String(lastIrBlocked ? "true" : "false");
  j += "}";
  server.send(200, "application/json", j);
}

// -------------------- SETUP --------------------
void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println("\n=== AI SENTINEL Host + Rear IR ===");

  pinMode(IN1, OUTPUT); pinMode(IN2, OUTPUT);
  pinMode(IN3, OUTPUT); pinMode(IN4, OUTPUT);
  digitalWrite(IN1, LOW); digitalWrite(IN2, LOW);
  digitalWrite(IN3, LOW); digitalWrite(IN4, LOW);

  pinMode(ENA, OUTPUT); pinMode(ENB, OUTPUT);
  digitalWrite(ENA, LOW); digitalWrite(ENB, LOW);

  pinMode(IR_REAR_PIN, INPUT);  // use INPUT_PULLUP if module needs it

  scanServo.setPeriodHertz(50);
  scanServo.attach(SERVO_PIN, 500, 2500);
  servoGo(ANGLE_CENTER);
  delay(200);
  servoGo(ANGLE_LEFT);  delay(200);
  servoGo(ANGLE_RIGHT); delay(200);
  servoGo(ANGLE_CENTER);
  Serial.println("Servo OK");

  ledcAttach(ENA, PWM_FREQ, PWM_BITS);
  ledcAttach(ENB, PWM_FREQ, PWM_BITS);
  ledcWrite(ENA, 0); ledcWrite(ENB, 0);

  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  stopAll();

  Serial.print("IR rear test: ");
  Serial.println(irRearBlocked() ? "BLOCKED" : "CLEAR");

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("WiFi");
  int n = 0;
  while (WiFi.status() != WL_CONNECTED && n < 40) {
    delay(400); Serial.print("."); n++;
  }
  Serial.println();
  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("IP: ");
    Serial.println(WiFi.localIP());
  }

  const char* headerKeys[] = {"X-API-Key"};
  server.collectHeaders(headerKeys, 1);

  server.on("/", handleRoot);
  server.on("/api/status", handleStatus);
  server.on("/control", handleControl);
  server.begin();
  Serial.println("Ready");
}

void loop() {
  server.handleClient();
  safetyWatchdog();                 // always: IR while reversing
  if (roverMode == MODE_AUTO) runAutonomous();
}