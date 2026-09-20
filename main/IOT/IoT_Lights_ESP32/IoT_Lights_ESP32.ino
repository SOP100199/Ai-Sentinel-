/*
 * AI SENTINEL — IoT Lights Controller (ESP32)
 * Room / Study / Bed lights over HTTP
 *
 * Backend: http://IOT_IP/control?cmd=BED_LIGHT_OFF
 *          http://IOT_IP/api/status
 */

#include <WiFi.h>
#include <WebServer.h>

// ===================== WIFI (SAME as laptop + rover) =====================
const char* WIFI_SSID     = "Adithya";        // <-- must match laptop
const char* WIFI_PASSWORD = "12345678";   // <-- your real password

// ===================== RELAY PINS =====================
#define PIN_ROOM_LIGHT   5
#define PIN_STUDY_LIGHT  18
#define PIN_BED_LIGHT    19

/*
 * If lights stay ON when software says OFF → flip this to false.
 * Most modules: true (LOW = ON). Some boards: false (HIGH = ON).
 */
const bool RELAY_ACTIVE_LOW = false;  // try false first if lights glow at boot

WebServer server(80);

bool roomOn  = false;
bool studyOn = false;
bool bedOn   = false;

void writeRelayPin(int pin, bool lightOn) {
  if (RELAY_ACTIVE_LOW) {
    digitalWrite(pin, lightOn ? LOW : HIGH);   // LOW = ON
  } else {
    digitalWrite(pin, lightOn ? HIGH : LOW);   // HIGH = ON
  }
}

void applyLights() {
  writeRelayPin(PIN_ROOM_LIGHT,  roomOn);
  writeRelayPin(PIN_STUDY_LIGHT, studyOn);
  writeRelayPin(PIN_BED_LIGHT,   bedOn);
}

void allOff() {
  roomOn = studyOn = bedOn = false;
  applyLights();
}

String statusJson() {
  String j = "{";
  j += "\"success\":true,";
  j += "\"room\":"  + String(roomOn  ? "true" : "false") + ",";
  j += "\"study\":" + String(studyOn ? "true" : "false") + ",";
  j += "\"bed\":"   + String(bedOn   ? "true" : "false") + ",";
  j += "\"ip\":\"" + WiFi.localIP().toString() + "\"";
  j += "}";
  return j;
}

void handleRoot() {
  server.send(200, "application/json",
              "{\"success\":true,\"service\":\"AI Sentinel IoT\"}");
}

void handleStatus() {
  server.send(200, "application/json", statusJson());
}

void handleControl() {
  String cmd = server.arg("cmd");
  cmd.toUpperCase();
  cmd.trim();

  Serial.print("[CMD] ");
  Serial.println(cmd);

  if (cmd.length() == 0) {
    server.send(400, "application/json",
                "{\"success\":false,\"reason\":\"missing cmd\"}");
    return;
  }

  if (cmd == "LIGHTS_ON" || cmd == "ROOM_ON" || cmd == "LIGHT_ON") {
    roomOn = true;
  } else if (cmd == "LIGHTS_OFF" || cmd == "ROOM_OFF" || cmd == "LIGHT_OFF") {
    roomOn = false;
  } else if (cmd == "STUDY_LIGHT_ON") {
    studyOn = true;
  } else if (cmd == "STUDY_LIGHT_OFF") {
    studyOn = false;
  } else if (cmd == "BED_LIGHT_ON") {
    bedOn = true;
  } else if (cmd == "BED_LIGHT_OFF") {
    bedOn = false;
  } else if (cmd == "ALL_ON") {
    roomOn = studyOn = bedOn = true;
  } else if (cmd == "ALL_OFF" || cmd == "STOP" || cmd == "STOP_ALL") {
    roomOn = studyOn = bedOn = false;
  } else {
    server.send(400, "application/json",
                "{\"success\":false,\"reason\":\"unknown cmd\"}");
    return;
  }

  applyLights();
  server.send(200, "application/json", statusJson());
}

void setup() {
  Serial.begin(115200);
  delay(300);
  Serial.println("\n=== AI SENTINEL IoT Lights ===");

  pinMode(PIN_ROOM_LIGHT, OUTPUT);
  pinMode(PIN_STUDY_LIGHT, OUTPUT);
  pinMode(PIN_BED_LIGHT, OUTPUT);

  // Force hardware OFF at boot (before WiFi)
  allOff();
  delay(50);
  allOff();

  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("WiFi ");
  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED && attempts < 40) {
    delay(400);
    Serial.print(".");
    attempts++;
  }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED) {
    Serial.print("WiFi OK. IoT IP: ");
    Serial.println(WiFi.localIP());
    Serial.println("Put this IP in .env as IOT_ESP32_HOST");
  } else {
    Serial.println("WiFi FAILED — fix SSID/password");
  }

  server.on("/", handleRoot);
  server.on("/api/status", handleStatus);
  server.on("/control", handleControl);
  server.begin();
  Serial.println("HTTP on port 80");
}

void loop() {
  server.handleClient();
}