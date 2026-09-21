"use strict";

const path = require("path");
const envResult = require("dotenv").config({
  path: path.join(__dirname, ".env"),
  override: true,
});

if (envResult.error) {
  console.warn("[ENV] Could not load .env:", envResult.error.message);
} else {
  console.log("[ENV] Loaded from", path.join(__dirname, ".env"));
}

const express = require("express");
const http = require("http");

const telegram = require("./telegram");
const intentRouter = require("./intentRouter");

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
    enabled: process.env.ESP32_ENABLED !== "0",
    host: process.env.ESP32_HOST || "10.67.169.207",
    port: Number(process.env.ESP32_PORT || 80),
    // MUST match firmware: const char* API_KEY = "CHANGE_THIS_SECRET";
    apiKey: process.env.ESP32_API_KEY || "CHANGE_THIS_SECRET",
    timeout: Number(process.env.ESP32_TIMEOUT_MS || 2500),
  },

  ollama: {
    endpoint: process.env.OLLAMA_ENDPOINT || "http://127.0.0.1:11434",
    model: process.env.OLLAMA_MODEL || "qwen2.5:3b",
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

console.log("[ENV] ESP32_HOST    =", CONFIG.esp32.host);
console.log("[ENV] ESP32_API_KEY =", CONFIG.esp32.apiKey ? "(set)" : "(EMPTY)");
console.log("[ENV] IOT_ESP32_HOST =", process.env.IOT_ESP32_HOST || "(default)");
console.log("[ENV] DEMO          =", CONFIG.demoMode ? "ON" : "OFF");

// ============================================================
// IOT ESP32
// ============================================================
const IOT = {
  enabled: process.env.IOT_ESP32_ENABLED !== "0",
  host: process.env.IOT_ESP32_HOST || "10.67.169.209",
  port: Number(process.env.IOT_ESP32_PORT || 80),
  timeout: Number(process.env.IOT_ESP32_TIMEOUT_MS || 1500),
};

async function sendIoTCommand(command) {
  if (!IOT.enabled) {
    return { success: false, reason: "IoT ESP32 disabled" };
  }

  try {
    const url = `http://${IOT.host}:${IOT.port}/control?cmd=${encodeURIComponent(command)}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IOT.timeout);

    const res = await fetch(url, { method: "GET", signal: controller.signal });
    clearTimeout(timer);

    if (!res.ok) {
      return { success: false, reason: `IoT HTTP ${res.status}` };
    }

    const data = await res.json().catch(() => ({}));
    return { success: true, data };
  } catch (err) {
    return { success: false, reason: err.message || "IoT offline" };
  }
}

// ============================================================
// AUTHORIZED USERS
// ============================================================
const AUTHORIZED_USERS = new Set(
  String(process.env.AUTHORIZED_USERS || "Aditya,Pavan,Sharmila,SOP")
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean)
);

// ============================================================
// MODE SYSTEM
// ============================================================
const MODES = {
  GUARD: "GUARD",
  IOT: "IOT",
  COMPANION: "COMPANION",
};

function normalizeMode(mode) {
  const m = String(mode || "").toUpperCase();
  if (m === "GUARD" || m === "SENTINEL") return MODES.GUARD;
  if (m === "IOT") return MODES.IOT;
  if (m === "COMPANION" || m === "ASSISTANT" || m === "MANUAL") return MODES.COMPANION;
  return MODES.COMPANION;
}

// ============================================================
// STATE
// ============================================================
const state = {
  backend: "online",
  mode: MODES.COMPANION,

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
    patrol: false,
    motion: "STOP",
    distance: null,
  },

  lights: {
    room: false,
    study: false,
    bed: false,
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
      { signal: controller.signal }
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
    if (data.distance != null) state.rover.distance = data.distance;
    if (data.motion) state.rover.motion = data.motion;
    if (data.mode) state.rover.mode = data.mode;
    return state.esp32.online;
  } catch {
    clearTimeout(timer);
    state.esp32.online = false;
    return false;
  }
}

async function sendESP32Command(command, speed = null) {
  if (!CONFIG.esp32.enabled) {
    return { success: false, reason: "ESP32 disabled in config" };
  }

  const online = await checkESP32(true);
  if (!online) {
    return { success: false, reason: "ESP32 is offline" };
  }

  try {
    let url = `http://${CONFIG.esp32.host}:${CONFIG.esp32.port}/control?cmd=${encodeURIComponent(command)}`;
    if (speed !== null && speed !== undefined && !Number.isNaN(Number(speed))) {
      url += `&speed=${encodeURIComponent(Number(speed))}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONFIG.esp32.timeout);

    const res = await fetch(url, {
      method: "GET",
      headers: {
        "X-API-Key": CONFIG.esp32.apiKey,
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    const bodyText = await res.text();
    console.log("[ESP32]", command, "→", res.status, bodyText);

    let data = {};
    try {
      data = JSON.parse(bodyText);
    } catch (_) {}

    if (!res.ok) {
      return {
        success: false,
        reason: data.reason || `ESP32 HTTP ${res.status}`,
      };
    }

    if (data.success === false) {
      return {
        success: false,
        reason: data.reason || "ESP32 rejected command",
      };
    }

    return { success: true, data };
  } catch (err) {
    state.esp32.online = false;
    console.error("[ESP32] error:", err.message);
    return { success: false, reason: err.message || "ESP32 request failed" };
  }
}

// ============================================================
// TTS → ESP32 (optional; firmware may not implement /speak)
// ============================================================
function speakOnESP32(text) {
  return new Promise((resolve) => {
    if (!CONFIG.tts.enabled || !text || !text.trim()) return resolve(false);
    if (!CONFIG.esp32.enabled || !CONFIG.esp32.host) return resolve(false);

    const encoded = encodeURIComponent(text.trim());
    const options = {
      hostname: CONFIG.esp32.host,
      port: CONFIG.esp32.port,
      path: `/speak?text=${encoded}`,
      method: "GET",
      timeout: CONFIG.esp32.timeout,
      headers: {
        "X-API-Key": CONFIG.esp32.apiKey,
      },
    };

    const req = http.request(options, (res) => {
      res.on("data", () => {});
      res.on("end", () =>
        resolve(res.statusCode >= 200 && res.statusCode < 300)
      );
    });

    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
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

function isMetaReply(text) {
  const t = String(text || "").toLowerCase();
  return (
    (t.includes("companion mode") && t.includes("concise")) ||
    t.includes("one short sentence") ||
    t.includes("max two") ||
    t.includes("i should keep") ||
    t.includes("the user said") ||
    t.includes("the response should") ||
    t.includes("since they're in") ||
    t.includes("since i am in") ||
    t.includes("okay, the user")
  );
}

function cleanReply(text) {
  if (!text) return "";

  let t = String(text).trim();
  t = t.replace(/^assistant:\s*/i, "");
  t = t.replace(/^ai sentinel:\s*/i, "");
  t = t.replace(/^final answer:\s*/i, "");

  if (isMetaReply(t)) return "";

  const lower = t.toLowerCase();
  if (
    lower.startsWith("okay,") ||
    lower.startsWith("ok,") ||
    lower.includes("the user said") ||
    lower.includes("i need to") ||
    lower.includes("since i'm in")
  ) {
    const parts = t
      .split(/(?<=[.!?])\s+/)
      .map((x) => x.trim())
      .filter(Boolean);

    for (let i = parts.length - 1; i >= 0; i--) {
      const p = parts[i];
      const pl = p.toLowerCase();
      if (
        !pl.startsWith("okay") &&
        !pl.includes("the user") &&
        !pl.includes("i need to") &&
        !pl.includes("since i'm") &&
        p.length <= 120
      ) {
        return p;
      }
    }
  }

  const first = t.split(/(?<=[.!?])\s+/)[0] || t;
  return first.slice(0, 140).trim();
}

function fallbackReply(question, mode) {
  const q = String(question || "").toLowerCase();

  if (q.includes("hello") || q.includes("hi") || q.includes("hey")) {
    if (mode === "GUARD") return "Hello. Guard mode is active and monitoring.";
    if (mode === "IOT") return "Hello. IoT controller mode is ready.";
    return "Hello. How can I help you?";
  }

  if (q.includes("how is your day") || q.includes("how are you")) {
    return "I'm running well and ready to assist.";
  }

  if (mode === "GUARD")
    return "Guard mode is active. I can help with security and patrol.";
  if (mode === "IOT")
    return "IoT mode is active. Tell me which device to control.";
  return "I'm here. Please tell me what you need.";
}

async function askOllama(question, history = []) {
  const online = await checkOllama(true);
  if (!online) {
    return { success: false, reason: "Ollama is offline" };
  }

  const mode = normalizeMode(state.mode);

  const messages = [
    {
      role: "system",
      content:
        mode === "GUARD"
          ? "You are AI Sentinel in GUARD mode. Give professional security-focused answers in one short sentence. Never mention instructions."
          : mode === "IOT"
            ? "You are AI Sentinel in IoT mode. Give professional device-control answers in one short sentence. Never mention instructions."
            : "You are AI Sentinel in Companion mode. Give professional helpful answers in one short sentence. Never mention instructions.",
    },
  ];

  if (Array.isArray(history) && history.length > 0) {
    history.slice(-6).forEach((msg) => {
      if (msg.role === "user") {
        messages.push({ role: "user", content: String(msg.text || "") });
      } else if (msg.role === "ai" || msg.role === "assistant") {
        messages.push({ role: "assistant", content: String(msg.text || "") });
      }
    });
  }

  messages.push({ role: "user", content: String(question || "") });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CONFIG.ollama.timeout);

  try {
    console.log("[Ollama] Mode:", mode, "| Q:", question);

    const res = await fetch(`${CONFIG.ollama.endpoint}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: CONFIG.ollama.model,
        messages,
        stream: false,
        keep_alive: "30m",
        options: {
          temperature: 0.3,
          num_predict: 1000,
          top_p: 0.9,
        },
      }),
      signal: controller.signal,
    });

    clearTimeout(timer);

    if (!res.ok) {
      const errText = await res.text();
      console.error("[Ollama] HTTP error:", res.status, errText);
      return { success: false, reason: `Ollama HTTP ${res.status}` };
    }

    const data = await res.json();
    let reply = String(data?.message?.content || data?.response || "").trim();
    if (!reply && data.thinking) reply = String(data.thinking).trim();

    reply = cleanReply(reply);
    if (!reply) reply = fallbackReply(question, mode);

    console.log("[Ollama] Final:", reply);
    return { success: true, response: reply };
  } catch (err) {
    clearTimeout(timer);
    console.error("[Ollama] Error:", err.message);
    return { success: false, reason: err.message };
  }
}

async function askOllamaRaw(prompt) {
  const online = await checkOllama();
  if (!online) return { success: false, reason: "Ollama offline" };

  try {
    const res = await fetch(`${CONFIG.ollama.endpoint}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: CONFIG.ollama.model,
        prompt,
        stream: false,
        options: { temperature: 0.1, num_predict: 80 },
      }),
    });
    if (!res.ok) return { success: false, reason: `HTTP ${res.status}` };
    const data = await res.json();
    return { success: true, response: String(data.response || "").trim() };
  } catch (e) {
    return { success: false, reason: e.message };
  }
}

// ============================================================
// COMMAND RESOLUTION (legacy / fallback)
// ============================================================
function resolveCommand(text) {
  if (!text) return null;
  const t = String(text).toLowerCase().trim();

  if (
    t === "stop" ||
    t.includes("stop everything") ||
    t.includes("stop the robot") ||
    t.includes("emergency stop") ||
    t.includes("cancel everything") ||
    t.includes("stop all")
  ) {
    return "STOP_ALL";
  }

  if (
    t.includes("forward") ||
    t.includes("go straight") ||
    t.includes("move ahead") ||
    t.includes("drive forward") ||
    t === "go"
  )
    return "FORWARD";

  if (t.includes("back") || t.includes("reverse") || t.includes("move back"))
    return "REVERSE";

  if (t.includes("left") || t.includes("take a left")) return "LEFT";
  if (t.includes("right") || t.includes("take a right")) return "RIGHT";

  if (
    t.includes("start patrol") ||
    t.includes("begin patrol") ||
    t.includes("start security") ||
    t.includes("activate sentinel") ||
    t.includes("start watching") ||
    t.includes("keep an eye")
  )
    return "START_PATROL";

  if (
    t.includes("stop patrol") ||
    t.includes("stop security") ||
    t.includes("stop watching")
  )
    return "STOP_PATROL";

  const speedMatch = t.match(/(?:speed|set speed).*?(\d{1,3})\s*%?/);
  if (speedMatch) {
    return {
      command: "SET_SPEED",
      speed: Math.min(255, Math.round(Number(speedMatch[1]) * 2.55)),
    };
  }

  if (t.includes("light") && (t.includes("on") || t.includes("turn on"))) {
    if (t.includes("bed")) return "BED_LIGHT_ON";
    if (t.includes("study")) return "STUDY_LIGHT_ON";
    return "LIGHT_ON";
  }
  if (t.includes("light") && (t.includes("off") || t.includes("turn off"))) {
    if (t.includes("bed")) return "BED_LIGHT_OFF";
    if (t.includes("study")) return "STUDY_LIGHT_OFF";
    return "LIGHT_OFF";
  }

  return null;
}

// ============================================================
// VOICE CONTEXT
// ============================================================
let voiceContext = {
  lastIntent: null,
  lastTarget: null,
  lastTime: 0,
};

const IOT_COMMANDS = new Set([
  "LIGHTS_ON",
  "LIGHTS_OFF",
  "LIGHT_ON",
  "LIGHT_OFF",
  "STUDY_LIGHT_ON",
  "STUDY_LIGHT_OFF",
  "BED_LIGHT_ON",
  "BED_LIGHT_OFF",
  "ALL_ON",
  "ALL_OFF",
]);

// ============================================================
// processVoiceCommand
// ============================================================
async function processVoiceCommand({ source = "voice", text = "", history = [] }) {
  const rawText = String(text || "").trim();
  if (!rawText) {
    return {
      success: false,
      mode: state.mode,
      message: "I didn't catch that.",
      voiceState: "ERROR",
    };
  }

  const cleaned = intentRouter.preprocess(rawText);
  let intentObj = intentRouter.matchDeterministic(cleaned, voiceContext);

  if (!intentObj) {
    const prompt = intentRouter.buildIntentPrompt(cleaned, state);
    const llm = await askOllamaRaw(prompt);

    if (llm.success) {
      try {
        let body = llm.response.trim();
        if (body.startsWith("```")) {
          body = body.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
        }
        const parsed = JSON.parse(body);
        intentObj = intentRouter.validateIntent(parsed);
      } catch {
        intentObj = { type: "chat" };
      }
    } else {
      intentObj = { type: "chat" };
    }
  }

  if (intentObj.type === "ambiguous") {
    return {
      success: true,
      mode: state.mode,
      message: intentObj.message || "Could you clarify that?",
      voiceState: "COMPLETED",
    };
  }

  if (intentObj.type === "chat") {
    const answer = await askOllama(cleaned, history);
    if (!answer.success) {
      return {
        success: false,
        mode: state.mode,
        message: answer.reason || "Assistant is unavailable.",
        voiceState: "ERROR",
      };
    }

    speakOnESP32(answer.response).catch(() => {});

    logActivity({
      source,
      command: "CHAT",
      mode: state.mode,
      status: "success",
      message: answer.response.slice(0, 80),
    });

    return {
      success: true,
      mode: state.mode,
      message: answer.response,
      voiceState: "COMPLETED",
    };
  }

  const { command, speed } = intentRouter.intentToCommand(intentObj);

  voiceContext.lastIntent = intentObj.intent;
  voiceContext.lastTarget = intentObj.target || null;
  voiceContext.lastTime = Date.now();

  if (command === "START_PATROL" || intentObj.intent === "START_SENTINEL") {
    state.mode = MODES.GUARD;
    state.rover.state = "PATROL";
    state.rover.patrol = true;
  }

  if (
    command === "STOP_PATROL" ||
    command === "STOP_ALL" ||
    command === "STOP" ||
    intentObj.intent === "STOP_SENTINEL"
  ) {
    state.rover.state = "STOPPED";
    state.rover.patrol = false;
  }

  if (command === "MODE_MANUAL" || intentObj.intent === "MODE_MANUAL") {
    state.mode = MODES.COMPANION;
    state.rover.mode = "MANUAL";
    state.rover.patrol = false;
  }

  if (command === "MODE_IOT" || intentObj.intent === "MODE_IOT") {
    state.mode = MODES.IOT;
  }

  if (command === "MODE_COMPANION" || intentObj.intent === "MODE_ASSISTANT") {
    state.mode = MODES.COMPANION;
    state.rover.patrol = false;
  }

  let result = { success: false, reason: "Unknown command" };

  if (CONFIG.demoMode) {
    result = { success: true };
  } else if (IOT_COMMANDS.has(command)) {
    let iotCmd = command;
    if (command === "LIGHT_ON") iotCmd = "LIGHTS_ON";
    if (command === "LIGHT_OFF") iotCmd = "LIGHTS_OFF";
    result = await sendIoTCommand(iotCmd);
    if (result.success && result.data) {
      state.lights = {
        room: !!result.data.room,
        study: !!result.data.study,
        bed: !!result.data.bed,
      };
    }
  } else if (command === "STATUS") {
    const dist = state.rover.distance ?? "--";
    const motion = state.rover.state || state.rover.motion || "STOP";
    result = {
      success: true,
      statusText:
        `Mode ${state.mode}. Rover ${motion}. Distance ${dist} cm. ` +
        `Lights: room ${state.lights.room ? "on" : "off"}, ` +
        `study ${state.lights.study ? "on" : "off"}, ` +
        `bed ${state.lights.bed ? "on" : "off"}.`,
    };
  } else {
    result = await sendESP32Command(command, speed);
    if (result.success) {
      if (speed != null) state.rover.speed = speed;
      if (["FORWARD", "REVERSE", "LEFT", "RIGHT"].includes(command)) {
        state.rover.state = command;
        state.rover.motion = command;
      }
      if (command === "STOP" || command === "STOP_ALL") {
        state.rover.state = "STOPPED";
        state.rover.motion = "STOP";
      }
    }
  }

  let message;
  if (command === "STATUS" && result.statusText) {
    message = result.statusText;
  } else {
    message = intentRouter.confirmationMessage(
      intentObj,
      result.success,
      result.reason
    );
  }

  const entry = logActivity({
    source,
    command,
    mode: state.mode,
    status: result.success ? "success" : "failed",
    reason: result.reason,
    message: String(message).slice(0, 80),
  });

  return {
    success: result.success,
    mode: state.mode,
    command,
    message,
    voiceState: result.success ? "COMPLETED" : "ERROR",
    activity: entry,
    lights: state.lights,
  };
}

// ============================================================
// processCommand (dashboard / buttons / telegram)
// ============================================================
async function processCommand({
  source = "api",
  text = "",
  command = null,
  history = [],
  speed = null,
}) {
  if (!command && text && String(text).trim()) {
    return processVoiceCommand({
      source,
      text: String(text).trim(),
      history: Array.isArray(history) ? history : [],
    });
  }

  let cmd = command ? String(command).trim().toUpperCase() : null;
  let spd = speed != null ? Number(speed) : null;

  if (!cmd && text) {
    const resolved = resolveCommand(text);
    if (resolved && typeof resolved === "object") {
      cmd = resolved.command;
      spd = resolved.speed;
    } else if (resolved) {
      cmd = resolved;
    }
  }

  if (!cmd) {
    const answer = await askOllama(text || "", history);
    return {
      success: answer.success,
      mode: state.mode,
      message: answer.success ? answer.response : answer.reason,
    };
  }

  if (cmd === "START_PATROL") {
    state.mode = MODES.GUARD;
    state.rover.state = "PATROL";
    state.rover.patrol = true;
  }
  if (cmd === "STOP_PATROL" || cmd === "STOP" || cmd === "STOP_ALL" || cmd === "EMERGENCY") {
    state.rover.state = "STOPPED";
    state.rover.patrol = false;
  }
  if (cmd === "MODE_GUARD" || cmd === "MODE_SENTINEL") {
    state.mode = MODES.GUARD;
  }
  if (cmd === "MODE_IOT") {
    state.mode = MODES.IOT;
  }
  if (cmd === "MODE_COMPANION" || cmd === "MODE_MANUAL") {
    state.mode = MODES.COMPANION;
    if (cmd === "MODE_MANUAL") {
      state.rover.mode = "MANUAL";
      state.rover.patrol = false;
    }
  }

  let result = { success: false, reason: "Unknown command" };

  if (CONFIG.demoMode) {
    console.warn("[DEMO] Command not sent to hardware:", cmd);
    result = { success: true };
  } else if (IOT_COMMANDS.has(cmd)) {
    let iotCmd = cmd;
    if (cmd === "LIGHT_ON") iotCmd = "LIGHTS_ON";
    if (cmd === "LIGHT_OFF") iotCmd = "LIGHTS_OFF";
    result = await sendIoTCommand(iotCmd);
    if (result.success && result.data) {
      state.lights = {
        room: !!result.data.room,
        study: !!result.data.study,
        bed: !!result.data.bed,
      };
    }
  } else {
    result = await sendESP32Command(cmd, spd);
    if (result.success) {
      if (spd != null) state.rover.speed = spd;
      if (["FORWARD", "REVERSE", "LEFT", "RIGHT"].includes(cmd)) {
        state.rover.state = cmd;
        state.rover.motion = cmd;
      }
      if (cmd === "STOP" || cmd === "STOP_ALL" || cmd === "EMERGENCY") {
        state.rover.state = "STOPPED";
        state.rover.motion = "STOP";
      }
    }
  }

  const entry = logActivity({
    source,
    command: cmd,
    mode: state.mode,
    status: result.success ? "success" : "failed",
    reason: result.reason,
  });

  return {
    success: result.success,
    command: cmd,
    mode: state.mode,
    message: result.success ? cmd : result.reason || "Command failed",
    reason: result.reason,
    activity: entry,
  };
}

// ============================================================
// VISION
// ============================================================
let lastSecurityAlert = 0;

async function handleVisionEvent(payload) {
  const detections = Array.isArray(payload.detections) ? payload.detections : [];
  const persons = detections.filter(
    (d) => String(d.class || "person").toLowerCase() === "person"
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

  if (persons.length === 0) state.vision.security = "CLEAR";
  else if (unknown.length > 0) state.vision.security = "INTRUDER";
  else state.vision.security = "OWNER";

  if (state.mode === MODES.GUARD) {
    if (state.vision.security === "INTRUDER")
      sendESP32Command("INTRUDER").catch(() => {});
    else if (state.vision.security === "OWNER")
      sendESP32Command("OWNER").catch(() => {});
    else sendESP32Command("CLEAR_EMOTION").catch(() => {});
  }

  if (
    unknown.length > 0 &&
    Date.now() - lastSecurityAlert > CONFIG.vision.cooldown * 1000
  ) {
    lastSecurityAlert = Date.now();
    const msg =
      `🚨 AI SENTINEL ALERT\n\nUnauthorized person detected!\n` +
      `Persons: ${persons.length}\nUnknown: ${unknown.join(", ") || "Unknown"}\n` +
      `Time: ${new Date().toLocaleString()}`;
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

  return { success: true, security: state.vision.security, mode: state.mode };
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
    model: CONFIG.ollama.model,
    uptime: Math.round(process.uptime()),
  });
});

app.get("/api/vision/stream", (req, res) => {
  const port = Number(process.env.VISION_PORT || 5001);
  const proxy = http.request(
    { hostname: "127.0.0.1", port, path: "/stream", method: "GET" },
    (up) => {
      res.writeHead(up.statusCode || 200, {
        "Content-Type":
          up.headers["content-type"] ||
          "multipart/x-mixed-replace; boundary=frame",
        "Cache-Control": "no-cache",
      });
      up.pipe(res);
    }
  );
  proxy.on("error", () => {
    if (!res.headersSent) res.status(502).send("Vision offline");
  });
  req.on("close", () => proxy.destroy());
  proxy.end();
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

app.get("/api/devices", (req, res) => {
  res.json({
    success: true,
    devices: [
      { id: "room", name: "Room Light", online: IOT.enabled, state: state.lights.room },
      { id: "study", name: "Study Light", online: IOT.enabled, state: state.lights.study },
      { id: "bed", name: "Bed Light", online: IOT.enabled, state: state.lights.bed },
    ],
  });
});

app.get("/api/rover", (req, res) => {
  res.json({
    success: true,
    status: state.rover.state || "STOPPED",
    mode: state.rover.mode || "MANUAL",
    systemMode: state.mode,
    battery: null,
    signal: null,
    speed: state.rover.speed || 0,
    patrol: !!state.rover.patrol,
    distance: state.rover.distance,
  });
});

app.post("/api/voice", async (req, res) => {
  try {
    const result = await processVoiceCommand({
      source: "voice",
      text: req.body?.text || "",
      history: Array.isArray(req.body?.history) ? req.body.history : [],
    });
    res.json(result);
  } catch (err) {
    console.error("[VOICE]", err);
    res.status(500).json({
      success: false,
      message: err.message || "Voice processing failed",
      voiceState: "ERROR",
    });
  }
});

app.get("/api/camera/stream", async (req, res) => {
  const visionHost = "127.0.0.1";
  const visionPort = process.env.VISION_PORT || 5001;
  const streamUrl = `http://${visionHost}:${visionPort}/stream`;

  try {
    const response = await fetch(streamUrl);
    if (!response.ok) {
      return res
        .status(502)
        .json({ success: false, reason: "Vision service not available" });
    }

    res.setHeader(
      "Content-Type",
      response.headers.get("content-type") ||
        "multipart/x-mixed-replace; boundary=frame"
    );
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "close");

    const reader = response.body.getReader();
    const pump = async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
      res.end();
    };
    pump().catch(() => res.end());
    req.on("close", () => reader.cancel());
  } catch {
    res
      .status(502)
      .json({ success: false, reason: "Failed to connect to vision service" });
  }
});

app.post("/api/command", async (req, res) => {
  try {
    const result = await processCommand({
      source: req.body?.source || "api",
      text: req.body?.text || "",
      command: req.body?.command || null,
      history: req.body?.history || [],
      speed: req.body?.speed != null ? req.body.speed : null,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message, reason: err.message });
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
    res.status(500).json({ success: false, message: err.message, reason: err.message });
  }
});

app.post("/api/rover/command", async (req, res) => {
  try {
    const result = await processCommand({
      source: "dashboard",
      command: req.body?.command,
      speed: req.body?.speed != null ? req.body.speed : null,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, message: err.message, reason: err.message });
  }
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
  console.log(`IoT       → ${IOT.host}:${IOT.port}`);
  console.log(`Ollama    → ${CONFIG.ollama.endpoint}`);
  console.log(`Model     → ${CONFIG.ollama.model}`);
  console.log(`Active    → ${state.mode}`);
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