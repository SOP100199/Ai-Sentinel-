"use strict";

require("dotenv").config();
const express = require("express");
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const telegram = require("./telegram"); // make sure this file exists

const app = express();
const PORT = Number(process.env.PORT || 3000);

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

// ============================================================
// CONFIG
// ============================================================
const CONFIG = {
  demoMode: process.env.MECHX4_DEMO === "1",

  esp32: {
    enabled: process.env.ESP32_ENABLED === "1",
    host: process.env.ESP32_HOST || "192.168.0.10",
    port: Number(process.env.ESP32_PORT || 80),
    apiKey: process.env.ESP32_API_KEY || "",
    timeout: Number(process.env.ESP32_TIMEOUT_MS || 2500),
  },

  ollama: {
    endpoint: process.env.OLLAMA_ENDPOINT || "http://127.0.0.1:11434",
    model: process.env.OLLAMA_MODEL || "llama3.1:latest",
    timeout: Number(process.env.OLLAMA_TIMEOUT_MS || 60000),
  },

  vision: {
    enabled: process.env.VISION_ENABLED === "1",
    source: process.env.VISION_SOURCE || "esp32cam",
    cooldown: Number(process.env.VISION_ALERT_COOLDOWN || 30),
  },

  tts: {
    enabled: process.env.TTS_ENABLED !== "0",
  },
};

// ============================================================
// AUTHORIZED USERS
// ============================================================
const AUTHORIZED_USERS = new Set(
  String(process.env.AUTHORIZED_USERS || "Aditya,Pavan,Sharmila,SOP")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean),
);

// ============================================================
// STATE
// ============================================================
const state = {
  backend: "online",
  mode: "COMPANION", // GUARD | IOT | COMPANION

  esp32: {
    online: false,
    lastSeen: null,
    telemetry: {},
  },

  ollama: {
    online: false,
    lastCheck: null,
  },

  rover: {
    mode: "MANUAL",
    state: "STOPPED",
    speed: 0,
  },

  vision: {
    source: CONFIG.vision.source,
    personPresent: false,
    personCount: 0,
    authorizedCount: 0,
    unknownCount: 0,
    authorizedUsers: [],
    unknownUsers: [],
    security: "CLEAR",
    detections: [],
    timestamp: null,
  },
};

// ============================================================
// ACTIVITY LOG
// ============================================================
const activity = [];

function logActivity(data) {
  const item = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 7),
    timestamp: new Date().toISOString(),
    ...data,
  };
  activity.unshift(item);
  if (activity.length > 100) activity.length = 100;
  return item;
}

// ============================================================
// ESP32 HELPERS
// ============================================================
let esp32LastCheck = 0;

async function checkESP32(force = false) {
  if (!CONFIG.esp32.enabled) {
    state.esp32.online = false;
    return false;
  }

  if (!force && Date.now() - esp32LastCheck < 4000) {
    return state.esp32.online;
  }

  esp32LastCheck = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.esp32.timeout);

  try {
    const res = await fetch(
      `http://${CONFIG.esp32.host}:${CONFIG.esp32.port}/api/status`,
      { signal: controller.signal },
    );
    clearTimeout(timer);

    if (!res.ok) {
      state.esp32.online = false;
      return false;
    }

    const data = await res.json();
    state.esp32.online = data?.success === true;
    state.esp32.lastSeen = new Date().toISOString();
    state.esp32.telemetry = data;
    return state.esp32.online;
  } catch {
    clearTimeout(timer);
    state.esp32.online = false;
    return false;
  }
}

async function sendESP32Command(command) {
  const online = await checkESP32(true);
  if (!online) {
    return { success: false, reason: "ESP32 is offline" };
  }

  try {
    const res = await fetch(
      `http://${CONFIG.esp32.host}:${CONFIG.esp32.port}/control?cmd=${encodeURIComponent(command)}`,
      {
        method: "GET",
        headers: { "X-API-Key": CONFIG.esp32.apiKey },
      },
    );

    if (!res.ok) {
      return { success: false, reason: `ESP32 HTTP ${res.status}` };
    }

    return { success: true };
  } catch (err) {
    state.esp32.online = false;
    return { success: false, reason: err.message };
  }
}

// ============================================================
// TTS → ESP32
// ============================================================
function speakOnESP32(text) {
  return new Promise((resolve) => {
    if (!CONFIG.tts.enabled || !text || !text.trim()) {
      return resolve(false);
    }

    if (!CONFIG.esp32.enabled || !CONFIG.esp32.host) {
      console.log("[TTS] ESP32 not configured");
      return resolve(false);
    }

    const encoded = encodeURIComponent(text.trim());
    const options = {
      hostname: CONFIG.esp32.host,
      port: CONFIG.esp32.port,
      path: `/speak?text=${encoded}`,
      method: "GET",
      timeout: CONFIG.esp32.timeout,
    };

    console.log(`[TTS] → ${CONFIG.esp32.host}:${CONFIG.esp32.port}`);

    const req = http.request(options, (res) => {
      res.on("data", () => {});
      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          console.log("[TTS] Accepted by ESP32");
          resolve(true);
        } else {
          console.log(`[TTS] ESP32 returned ${res.statusCode}`);
          resolve(false);
        }
      });
    });

    req.on("timeout", () => {
      req.destroy();
      console.log("[TTS] Timeout");
      resolve(false);
    });

    req.on("error", (err) => {
      console.log("[TTS] Error:", err.message);
      resolve(false);
    });

    req.end();
  });
}

// ============================================================
// OLLAMA
// ============================================================
let ollamaLastCheck = 0;

async function checkOllama(force = false) {
  if (!force && Date.now() - ollamaLastCheck < 10000) {
    return state.ollama.online;
  }

  ollamaLastCheck = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);

  try {
    const res = await fetch(`${CONFIG.ollama.endpoint}/api/tags`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    state.ollama.online = res.ok;
    state.ollama.lastCheck = new Date().toISOString();
    return res.ok;
  } catch {
    clearTimeout(timer);
    state.ollama.online = false;
    return false;
  }
}

async function askOllama(question, history = []) {
  const online = await checkOllama();
  if (!online) {
    return { success: false, reason: "Ollama is offline" };
  }

  // Keep only last 6 messages for speed
  let conversation = "";
  if (Array.isArray(history) && history.length > 0) {
    const recent = history.slice(-6);
    recent.forEach((msg) => {
      if (msg.role === "user") {
        conversation += `User: ${msg.text}\n`;
      } else if (msg.role === "ai" || msg.role === "assistant") {
        conversation += `Assistant: ${msg.text}\n`;
      }
    });
  }

  const prompt = `You are AI Sentinel, the intelligent assistant of the MechX4 robot.

Current mode: ${state.mode}
Vision security: ${state.vision.security}
Authorized people: ${[...AUTHORIZED_USERS].join(", ")}

Rules:
- Be natural, concise and helpful
- Keep replies short (1-3 sentences)
- Never invent hardware status
- Use the conversation history

${conversation}
User: ${question}
Assistant:`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.ollama.timeout);

  try {
    const res = await fetch(`${CONFIG.ollama.endpoint}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: CONFIG.ollama.model,
        prompt,
        stream: false,
        options: {
          temperature: 0.65,
          num_predict: 100, // keeps replies short + fast
        },
      }),
      signal: controller.signal,
    });

    clearTimeout(timer);

    if (!res.ok) {
      return { success: false, reason: `Ollama HTTP ${res.status}` };
    }

    const data = await res.json();
    return {
      success: true,
      response: String(data.response || "").trim(),
    };
  } catch (err) {
    clearTimeout(timer);
    return { success: false, reason: err.message };
  }
}
// ============================================================
// COMMAND RESOLUTION
// ============================================================
const HARDWARE_COMMANDS = new Set([
  "FORWARD",
  "REVERSE",
  "LEFT",
  "RIGHT",
  "STOP",
  "START_PATROL",
  "STOP_PATROL",
  "RETURN",
  "MODE_AUTO",
  "MODE_MANUAL",
  "LIGHTS_ON",
  "LIGHTS_OFF",
  "STOP_ALL",
  "MODE_GUARD",
  "MODE_IOT",
  "MODE_COMPANION",
  "ARM",
  "DISARM",
  "EMERGENCY",
  "OWNER",
  "INTRUDER",
  "CLEAR_EMOTION",
]);

function resolveCommand(text) {
  if (!text) return null;
  const t = String(text).toLowerCase().trim();

  if (t.includes("forward") || t === "go") return "FORWARD";
  if (t.includes("back") || t.includes("reverse")) return "REVERSE";
  if (t.includes("left")) return "LEFT";
  if (t.includes("right")) return "RIGHT";
  if (t.includes("stop")) return "STOP";
  if (t.includes("patrol") && t.includes("start")) return "START_PATROL";
  if (t.includes("patrol") && t.includes("stop")) return "STOP_PATROL";
  if (t.includes("guard mode") || t.includes("security mode"))
    return "MODE_GUARD";
  if (t.includes("iot mode") || t.includes("device mode")) return "MODE_IOT";
  if (t.includes("companion") || t.includes("assistant mode"))
    return "MODE_COMPANION";
  if (t.includes("emergency")) return "EMERGENCY";

  return null;
}

// ============================================================
// PROCESS COMMAND
// ============================================================
async function processCommand({
  source = "unknown",
  text = "",
  command = null,
  history = [],
}) {
  const raw = command || resolveCommand(text);

  // ---------- Natural language → Ollama ----------
  if (!raw) {
    const answer = await askOllama(text || "", history);
    if (!answer.success) {
      return { success: false, mode: "ASSISTANT", message: answer.reason };
    }

    // Speak the reply
    speakOnESP32(answer.response).catch(() => {});

    logActivity({
      source,
      command: "ASSISTANT",
      mode: "ASSISTANT",
      status: "success",
      message: answer.response.slice(0, 80),
    });

    return {
      success: true,
      mode: "ASSISTANT",
      message: answer.response,
    };
  }

  const cmd = String(raw).trim().toUpperCase();

  if (!HARDWARE_COMMANDS.has(cmd)) {
    return { success: false, reason: "Unknown command" };
  }

  // Update local mode
  if (cmd === "MODE_GUARD") state.mode = "GUARD";
  if (cmd === "MODE_IOT") state.mode = "IOT";
  if (cmd === "MODE_COMPANION") state.mode = "COMPANION";

  // Demo mode
  if (CONFIG.demoMode) {
    const entry = logActivity({
      source,
      command: cmd,
      mode: state.mode,
      status: "demo",
    });
    return {
      success: true,
      command: cmd,
      message: `Demo: ${cmd}`,
      activity: entry,
    };
  }

  // Real hardware
  const result = await sendESP32Command(cmd);

  const entry = logActivity({
    source,
    command: cmd,
    mode: state.mode,
    status: result.success ? "success" : "failed",
    reason: result.reason,
  });

  if (!result.success) {
    return {
      success: false,
      command: cmd,
      reason: result.reason,
      activity: entry,
    };
  }

  return { success: true, command: cmd, message: cmd, activity: entry };
}

// ============================================================
// VISION EVENT HANDLER
// ============================================================
let lastSecurityAlert = 0;

async function handleVisionEvent(payload) {
  const detections = Array.isArray(payload.detections)
    ? payload.detections
    : [];
  const persons = detections.filter(
    (d) => (d.class || "person").toLowerCase() === "person",
  );

  const authorized = [];
  const unknown = [];

  for (const p of persons) {
    const name = String(p.identity || "unknown").trim();
    if (AUTHORIZED_USERS.has(name.toLowerCase()) || p.authorized === true) {
      authorized.push(name);
    } else {
      unknown.push(name);
    }
  }

  state.vision.personPresent = persons.length > 0;
  state.vision.personCount = persons.length;
  state.vision.authorizedCount = authorized.length;
  state.vision.unknownCount = unknown.length;
  state.vision.authorizedUsers = [...new Set(authorized)];
  state.vision.unknownUsers = [...new Set(unknown)];
  state.vision.detections = detections;
  state.vision.timestamp = payload.timestamp || new Date().toISOString();

  // Update security state
  if (persons.length === 0) {
    state.vision.security = "CLEAR";
  } else if (unknown.length > 0) {
    state.vision.security = "INTRUDER";
  } else {
    state.vision.security = "OWNER"; // ← important
  }

  // Send emotion to ESP32 OLED
  if (state.vision.security === "INTRUDER") {
    sendESP32Command("INTRUDER").catch(() => {});
  } else if (state.vision.security === "OWNER") {
    sendESP32Command("OWNER").catch(() => {});
  } else {
    sendESP32Command("CLEAR_EMOTION").catch(() => {});
  }
  // Telegram alert
  if (
    unknown.length > 0 &&
    Date.now() - lastSecurityAlert > CONFIG.vision.cooldown * 1000
  ) {
    lastSecurityAlert = Date.now();
    const msg = `🚨 AI SENTINEL ALERT\n\nUnauthorized person detected!\nPersons: ${persons.length}\nUnknown: ${unknown.join(", ") || "Unknown"}\nTime: ${new Date().toLocaleString()}`;
    try {
      await telegram.sendAlert(msg);
    } catch (e) {
      console.error("[Telegram]", e.message);
    }
  }

  logActivity({
    source: "vision",
    command: state.vision.security,
    mode: "VISION",
    status: "success",
  });

  return { success: true, security: state.vision.security };
}

// ============================================================
// ROUTES
// ============================================================
app.get("/api/health", async (req, res) => {
  const [ollamaOk, esp32Ok] = await Promise.all([checkOllama(), checkESP32()]);
  res.json({
    success: true,
    backend: "online",
    esp32: esp32Ok ? "connected" : "offline",
    ollama: ollamaOk ? "ready" : "offline",
    mode: state.mode,
    uptime: Math.round(process.uptime()),
  });
});

app.get("/api/status", (req, res) => {
  res.json({ success: true, ...state });
});

app.get("/api/vision/status", (req, res) => {
  res.json({ success: true, ...state.vision });
});

app.get("/api/activity", (req, res) => {
  res.json({ success: true, activity });
});

// ============================================================
// CAMERA STREAM PROXY (Vision Service)
// ============================================================

app.get("/api/camera/stream", async (req, res) => {
  const visionHost = "127.0.0.1";
  const visionPort = process.env.VISION_PORT || 5001;

  const streamUrl = `http://${visionHost}:${visionPort}/stream`;

  console.log(`[Camera Proxy] Proxying → ${streamUrl}`);

  try {
    const response = await fetch(streamUrl);

    if (!response.ok) {
      return res.status(502).json({
        success: false,
        reason: "Vision service not available",
      });
    }

    // Forward headers
    res.setHeader(
      "Content-Type",
      response.headers.get("content-type") ||
        "multipart/x-mixed-replace; boundary=frame",
    );
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "close");

    // Pipe the stream
    const reader = response.body.getReader();

    const pump = async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
      res.end();
    };

    pump().catch((err) => {
      console.error("[Camera Proxy] Stream error:", err.message);
      res.end();
    });

    // If client disconnects
    req.on("close", () => {
      reader.cancel();
    });
  } catch (error) {
    console.error("[Camera Proxy] Error:", error.message);
    res.status(502).json({
      success: false,
      reason: "Failed to connect to vision service",
    });
  }
});
// ============================================================
// STUB ROUTES (prevent 404 errors from frontend)
// ============================================================

app.get("/api/devices", (req, res) => {
  res.json({
    success: true,
    devices: [],
  });
});

app.get("/api/rover", (req, res) => {
  res.json({
    success: true,
    status: state.rover.state || "STOPPED",
    mode: state.rover.mode || "MANUAL",
    battery: null,
    signal: null,
    speed: state.rover.speed || 0,
  });
});

app.post("/api/command", async (req, res) => {
  try {
    const result = await processCommand({
      source: req.body?.source || "api",
      text: req.body?.text || "",
      command: req.body?.command || null,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, reason: err.message });
  }
});
app.post("/api/assistant", async (req, res) => {
  try {
    const result = await processCommand({
      source: "dashboard",
      text: req.body?.text || "",
      history: req.body?.history || [],
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, reason: err.message });
  }
});
app.post("/api/rover/command", async (req, res) => {
  const result = await processCommand({
    source: "dashboard",
    command: req.body?.command,
  });
  res.json(result);
});

app.post("/api/vision/event", async (req, res) => {
  try {
    const result = await handleVisionEvent(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, reason: err.message });
  }
});

// ============================================================
// FRONTEND
// ============================================================
const frontendPath = path.join(__dirname, "frontend");
app.use(express.static(frontendPath));

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/")) return next();
  res.sendFile(path.join(frontendPath, "index.html"));
});

// ============================================================
// START
// ============================================================
async function start() {
  console.log("\n=================================================");
  console.log("     MECHX4 AI SENTINEL - COMMAND CENTER");
  console.log("=================================================");
  console.log(`Backend   → http://localhost:${PORT}`);
  console.log(`Mode      → ${CONFIG.demoMode ? "DEMO" : "REAL"}`);
  console.log(`ESP32     → ${CONFIG.esp32.host}:${CONFIG.esp32.port}`);
  console.log(`Ollama    → ${CONFIG.ollama.endpoint}`);
  console.log(`Vision    → ${CONFIG.vision.enabled ? "ENABLED" : "DISABLED"}`);
  console.log("=================================================\n");

  try {
    telegram.initTelegram(async (message) => {
      return processCommand({ source: "telegram", text: message });
    });
    console.log("[Telegram] Ready");
  } catch (e) {
    console.log("[Telegram] Not available:", e.message);
  }

  app.listen(PORT, "::", () => {
    console.log(`[Server] Listening on port ${PORT}`);
  });
}

start();
