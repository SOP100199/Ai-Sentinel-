"use strict";

require("dotenv").config();
const express = require("express");
const path = require("path");
const http = require("http");
const https = require("https");
const { spawn } = require("child_process");

const telegram = require("./telegram");

const app = express();

const PORT = Number(process.env.PORT || 3000);

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

// ============================================================
// CONFIGURATION
// ============================================================

const CONFIG = {
  demoMode: process.env.MECHX4_DEMO === "1",

  esp32: {
    enabled: process.env.ESP32_ENABLED === "1",
    host: process.env.ESP32_HOST || "192.168.0.11",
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

    source: process.env.VISION_SOURCE || "laptop",

    port: Number(process.env.VISION_PORT || 5001),

    cooldown: Number(process.env.VISION_ALERT_COOLDOWN || 30),
  },
  tts: {
    enabled: process.env.TTS_ENABLED !== "0",

    python: process.env.TTS_PYTHON || "python",

    bridge: path.join(__dirname, "voice", "tts_bridge.py"),
  },
};

// ============================================================
// AUTHORIZED PEOPLE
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
    id: Date.now().toString(36) + Math.random().toString(36).substring(2, 7),

    timestamp: new Date().toISOString(),

    ...data,
  };

  activity.unshift(item);

  if (activity.length > 100) {
    activity.length = 100;
  }

  return item;
}

// ============================================================
// ESP32
// ============================================================

let esp32LastCheck = 0;

async function checkESP32(force = false) {
  if (!CONFIG.esp32.enabled) {
    state.esp32.online = false;

    return false;
  }

  if (!force && Date.now() - esp32LastCheck < 5000) {
    return state.esp32.online;
  }

  esp32LastCheck = Date.now();

  const controller = new AbortController();

  const timer = setTimeout(() => controller.abort(), CONFIG.esp32.timeout);

  try {
    const response = await fetch(
      `http://${CONFIG.esp32.host}:${CONFIG.esp32.port}/api/status`,
      {
        signal: controller.signal,
      },
    );

    clearTimeout(timer);

    if (!response.ok) {
      state.esp32.online = false;

      return false;
    }

    const data = await response.json();

    state.esp32.online = data?.success === true;

    state.esp32.lastSeen = new Date().toISOString();

    state.esp32.telemetry = data;

    return state.esp32.online;
  } catch (error) {
    clearTimeout(timer);

    state.esp32.online = false;

    return false;
  }
}

// ============================================================
// SEND COMMAND TO ESP32
// ============================================================

async function sendESP32Command(command) {
  const online = await checkESP32(true);

  if (!online) {
    return {
      success: false,
      reason: "ESP32 is offline",
    };
  }

  try {
    const response = await fetch(
      `http://${CONFIG.esp32.host}:${CONFIG.esp32.port}/api/command`,
      {
        method: "POST",

        headers: {
          "Content-Type": "application/json",

          "X-API-Key": CONFIG.esp32.apiKey,
        },

        body: JSON.stringify({
          command,
        }),
      },
    );

    if (!response.ok) {
      return {
        success: false,
        reason: `ESP32 HTTP ${response.status}`,
      };
    }

    const data = await response.json();

    if (data.success === true) {
      return {
        success: true,
        data,
      };
    }

    return {
      success: false,
      reason: data.reason || "ESP32 rejected command",
    };
  } catch (error) {
    state.esp32.online = false;

    return {
      success: false,
      reason: error.message,
    };
  }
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
    const response = await fetch(`${CONFIG.ollama.endpoint}/api/tags`, {
      signal: controller.signal,
    });

    clearTimeout(timer);

    state.ollama.online = response.ok;

    state.ollama.lastCheck = new Date().toISOString();

    return response.ok;
  } catch {
    clearTimeout(timer);

    state.ollama.online = false;

    return false;
  }
}

// ============================================================
// OLLAMA REQUEST
// ============================================================

async function askOllama(question) {
  const online = await checkOllama();

  if (!online) {
    return {
      success: false,
      reason: "Ollama is offline",
    };
  }

  const prompt = `
You are AI Sentinel, the intelligent assistant
inside the MechX4 robotic system.

Be natural, concise and helpful.

You can discuss:
- robotics
- electronics
- programming
- sensors
- computer vision
- MechX4
- general questions

IMPORTANT:
Never claim hardware state unless it is present
in the supplied live telemetry.

Never directly invent or execute hardware commands.

CURRENT SYSTEM:

${JSON.stringify(state, null, 2)}

AUTHORIZED PEOPLE:

${[...AUTHORIZED_USERS].join(", ")}

USER:

${question}
`;

  const controller = new AbortController();

  const timer = setTimeout(() => controller.abort(), CONFIG.ollama.timeout);

  try {
    const response = await fetch(`${CONFIG.ollama.endpoint}/api/generate`, {
      method: "POST",

      headers: {
        "Content-Type": "application/json",
      },

      body: JSON.stringify({
        model: CONFIG.ollama.model,

        prompt,

        stream: false,
      }),

      signal: controller.signal,
    });

    clearTimeout(timer);

    if (!response.ok) {
      return {
        success: false,
        reason: `Ollama HTTP ${response.status}`,
      };
    }

    const data = await response.json();

    return {
      success: true,
      response: String(data.response || "").trim(),
    };
  } catch (error) {
    clearTimeout(timer);

    return {
      success: false,
      reason: error.message,
    };
  }
}

// ============================================================
// TTS → ESP32
// ============================================================

function speakOnESP32(text) {
  return new Promise((resolve) => {
    if (!CONFIG.tts.enabled) {
      console.log("[TTS] Disabled");
      return resolve(false);
    }

    if (!text || !text.trim()) {
      console.log("[TTS] Empty text");
      return resolve(false);
    }

    if (!CONFIG.esp32.host) {
      console.log("[TTS] ESP32 host missing");
      return resolve(false);
    }

    console.log("");
    console.log("[TTS] Sending AI response to speaker...");
    console.log("[TTS] ESP32:", CONFIG.esp32.host);

    const python = spawn(
      CONFIG.tts.python,
      [CONFIG.tts.bridge, text, CONFIG.esp32.host],
      {
        windowsHide: true,
      },
    );

    let stderr = "";

    python.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    python.stdout.on("data", (data) => {
      console.log("[TTS]", data.toString().trim());
    });

    python.on("error", (error) => {
      console.error("[TTS] Failed to start:", error.message);

      resolve(false);
    });

    python.on("close", (code) => {
      if (code === 0) {
        console.log("[TTS] Audio sent successfully.");

        resolve(true);
      } else {
        console.error(`[TTS] Bridge exited with code ${code}`);

        if (stderr) {
          console.error("[TTS]", stderr.trim());
        }

        resolve(false);
      }
    });
  });
}

// ============================================================
// COMMAND TABLE
// ============================================================

const COMMANDS = new Set([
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
]);

// ============================================================
// NATURAL LANGUAGE COMMAND RESOLUTION
// ============================================================

function resolveCommand(text) {
  if (!text) {
    return null;
  }

  const t = String(text).toLowerCase().trim().replace(/\s+/g, " ");

  if (
    t === "forward" ||
    t.includes("move forward") ||
    t.includes("go forward")
  ) {
    return "FORWARD";
  }

  if (
    t === "backward" ||
    t === "reverse" ||
    t.includes("move backward") ||
    t.includes("go backward") ||
    t.includes("move back")
  ) {
    return "REVERSE";
  }

  if (t === "left" || t.includes("turn left")) {
    return "LEFT";
  }

  if (t === "right" || t.includes("turn right")) {
    return "RIGHT";
  }

  if (
    t === "stop" ||
    t.includes("stop rover") ||
    t.includes("stop the rover")
  ) {
    return "STOP";
  }

  if (t.includes("start patrol") || t.includes("begin patrol")) {
    return "START_PATROL";
  }

  if (t.includes("stop patrol")) {
    return "STOP_PATROL";
  }

  if (t === "return" || t.includes("return home") || t.includes("go home")) {
    return "RETURN";
  }

  if (t.includes("autonomous mode") || t.includes("auto mode")) {
    return "MODE_AUTO";
  }

  if (t.includes("manual mode")) {
    return "MODE_MANUAL";
  }

  if (t.includes("emergency stop") || t.includes("stop everything")) {
    return "STOP_ALL";
  }

  if (t.includes("lights on") || t.includes("turn on lights")) {
    return "LIGHTS_ON";
  }

  if (t.includes("lights off") || t.includes("turn off lights")) {
    return "LIGHTS_OFF";
  }

  return null;
}

// ============================================================
// COMMAND EXECUTION
// ============================================================

async function processCommand({
  source = "unknown",

  text = "",

  command = null,
}) {
  const raw = command || resolveCommand(text);

  if (!raw) {
    const answer = await askOllama(text);

    if (!answer || !answer.response) {
      return {
        success: false,
        mode: "ASSISTANT",
        message: "I could not generate a response.",
      };
    }

    const responseText = answer.response;

    // Send the SAME LLM response to the speaker.
    // Do not wait for audio playback.
    speakOnESP32(responseText).catch((error) => {
      console.error("[TTS] ESP32 voice error:", error.message);
    });

    speakOnESP32(responseText).catch((error) => {
      console.error("[TTS] ESP32 voice error:", error.message);
    });

    return {
      success: true,
      mode: "ASSISTANT",
      message: responseText,
    };
  }

  const normalized = String(raw).trim().toUpperCase();

  if (!COMMANDS.has(normalized)) {
    return {
      success: false,

      reason: "Invalid hardware command",
    };
  }

  // ========================================================
  // DEMO
  // ========================================================

  if (CONFIG.demoMode) {
    applyCommandState(normalized);

    const entry = logActivity({
      source,

      command: normalized,

      mode: "SENTINEL",

      status: "demo",
    });

    return {
      success: true,

      command: normalized,

      message: `Demo command: ${normalized}`,

      activity: entry,
    };
  }

  // ========================================================
  // REAL HARDWARE
  // ========================================================

  const result = await sendESP32Command(normalized);

  if (!result.success) {
    const entry = logActivity({
      source,

      command: normalized,

      mode: "SENTINEL",

      status: "failed",

      reason: result.reason,
    });

    return {
      success: false,

      command: normalized,

      reason: result.reason,

      activity: entry,
    };
  }

  applyCommandState(normalized);

  const entry = logActivity({
    source,

    command: normalized,

    mode: "SENTINEL",

    status: "success",
  });

  return {
    success: true,

    command: normalized,

    message: normalized,

    activity: entry,
  };
}

// ============================================================
// APPLY LOCAL STATE
// ============================================================

function applyCommandState(command) {
  switch (command) {
    case "FORWARD":
    case "REVERSE":
    case "LEFT":
    case "RIGHT":
      state.rover.state = command;

      break;

    case "STOP":
    case "STOP_ALL":
    case "STOP_PATROL":
      state.rover.state = "STOPPED";

      break;

    case "START_PATROL":
      state.rover.state = "PATROL";

      state.rover.mode = "AUTO";

      break;

    case "RETURN":
      state.rover.state = "RETURNING";

      break;

    case "MODE_AUTO":
      state.rover.mode = "AUTO";

      break;

    case "MODE_MANUAL":
      state.rover.mode = "MANUAL";

      break;
  }
}

// ============================================================
// VISION SECURITY
// ============================================================

let lastSecurityAlert = 0;

function isAuthorized(name) {
  if (!name) {
    return false;
  }

  const normalized = String(name).trim().toLowerCase();

  return AUTHORIZED_USERS.has(normalized);
}

async function handleVisionEvent(payload) {
  const detections = Array.isArray(payload.detections)
    ? payload.detections
    : [];

  const persons = detections.filter(
    (d) => String(d.class || "person").toLowerCase() === "person",
  );

  const authorized = [];

  const unknown = [];

  for (const person of persons) {
    const identity = String(person.identity || "unknown").trim();

    const verified = person.authorized === true || isAuthorized(identity);

    if (verified) {
      authorized.push(identity);
    } else {
      unknown.push(identity);
    }
  }

  const personPresent = persons.length > 0;

  state.vision.personPresent = personPresent;

  state.vision.personCount = persons.length;

  state.vision.authorizedCount = authorized.length;

  state.vision.unknownCount = unknown.length;

  state.vision.authorizedUsers = [...new Set(authorized)];

  state.vision.unknownUsers = [...new Set(unknown)];

  state.vision.detections = detections;

  state.vision.timestamp = payload.timestamp || new Date().toISOString();

  // ========================================================
  // SECURITY STATE
  // ========================================================

  if (!personPresent) {
    state.vision.security = "CLEAR";
  } else if (unknown.length > 0) {
    state.vision.security = "INTRUDER";
  } else {
    state.vision.security = "AUTHORIZED";
  }

  logActivity({
    source: "vision",

    command: state.vision.security,

    mode: "VISION",

    status: "success",

    personCount: persons.length,

    authorized: authorized,

    unknown: unknown,
  });

  // ========================================================
  // TELEGRAM ALERT
  // ========================================================

  if (
    personPresent &&
    unknown.length > 0 &&
    Date.now() - lastSecurityAlert >= CONFIG.vision.cooldown * 1000
  ) {
    lastSecurityAlert = Date.now();

    const message = `🚨 AI SENTINEL SECURITY ALERT

Unauthorized / unverified person detected.

Persons: ${persons.length}

Authorized:
${authorized.length ? authorized.join(", ") : "None"}

Unknown:
${unknown.length ? unknown.join(", ") : "Unknown"}

Time:
${new Date().toLocaleString()}`;

    try {
      await telegram.sendAlert(message);
    } catch (error) {
      console.error("[Telegram] Alert error:", error.message);
    }
  }

  return {
    success: true,

    personPresent,

    personCount: persons.length,

    authorized,

    unknown,

    security: state.vision.security,
  };
}

// ============================================================
// VISION EVENT API
// ============================================================

app.post("/api/vision/event", async (req, res) => {
  try {
    const result = await handleVisionEvent(req.body || {});

    res.json(result);
  } catch (error) {
    console.error("[Vision] Event error:", error);

    res.status(500).json({
      success: false,

      reason: error.message,
    });
  }
});

// ============================================================
// HEALTH
// ============================================================

app.get("/api/health", async (req, res) => {
  const [ollama, esp32] = await Promise.all([checkOllama(), checkESP32()]);

  res.json({
    success: true,

    backend: "online",

    esp32: esp32 ? "connected" : "offline",

    ollama: ollama ? "ready" : "offline",

    ollamaModel: CONFIG.ollama.model,

    vision: CONFIG.vision.enabled ? "enabled" : "disabled",

    uptime: Math.round(process.uptime()),
  });
});

// ============================================================
// STATUS
// ============================================================

app.get("/api/status", (req, res) => {
  res.json({
    success: true,

    authorizedUsers: [...AUTHORIZED_USERS],

    ...state,
  });
});

app.get("/api/vision/status", (req, res) => {
  res.json({
    success: true,

    ...state.vision,
  });
});

app.get("/api/activity", (req, res) => {
  res.json({
    success: true,

    activity,
  });
});

// ============================================================
// COMMAND APIs
// ============================================================

app.post("/api/command", async (req, res) => {
  try {
    const result = await processCommand({
      source: req.body?.source || "api",

      text: req.body?.text || "",

      command: req.body?.command || null,
    });

    res.json(result);
  } catch (error) {
    console.error("[Command]", error);

    res.status(500).json({
      success: false,

      reason: error.message,
    });
  }
});

app.post("/api/assistant", async (req, res) => {
  try {
    const result = await processCommand({
      source: "dashboard",

      text: req.body?.text || "",
    });

    res.json(result);
  } catch (error) {
    res.status(500).json({
      success: false,

      reason: error.message,
    });
  }
});

app.post("/api/rover/command", async (req, res) => {
  const result = await processCommand({
    source: "dashboard",

    command: req.body?.command,
  });

  res.json(result);
});

// ============================================================
// CAMERA PROXY
// ============================================================

function cameraBase(host, port) {
  const cleanHost = String(host || "")
    .replace(/^https?:\/\//i, "")
    .split("/")[0];

  if (!cleanHost) {
    return null;
  }

  const p = Number(port || 80);

  return {
    host: cleanHost,

    port: p,

    url: `http://${cleanHost}:${p}`,
  };
}

app.get("/api/camera/stream", (req, res) => {
  const cam = cameraBase(req.query.host, req.query.port);

  if (!cam) {
    return res.status(400).json({
      success: false,

      reason: "Camera host missing",
    });
  }

  const request = http.get(cam.url + "/stream", (response) => {
    res.writeHead(
      response.statusCode || 200,

      {
        "Content-Type":
          response.headers["content-type"] ||
          "multipart/x-mixed-replace; boundary=frame",

        "Cache-Control": "no-cache",
      },
    );

    response.pipe(res);
  });

  request.setTimeout(8000, () => request.destroy());

  request.on("error", () => {
    if (!res.headersSent) {
      res.status(502).json({
        success: false,

        reason: "Camera unreachable",
      });
    }
  });

  res.on("close", () => request.destroy());
});

function speakOnESP32(text) {
  if (!CONFIG.esp32.enabled) {
    console.log("[TTS] ESP32 disabled.");
    return Promise.resolve();
  }

  if (!text || !text.trim()) {
    return Promise.resolve();
  }

  const encodedText = encodeURIComponent(text.trim());

  const options = {
    hostname: CONFIG.esp32.host,
    port: CONFIG.esp32.port,
    path: `/speak?text=${encodedText}`,
    method: "GET",
    timeout: CONFIG.esp32.timeout
  };

  console.log(
    `[TTS] Sending to ESP32 ${CONFIG.esp32.host}:${CONFIG.esp32.port}`
  );

  return new Promise((resolve, reject) => {
    const req = http.request(options, (res) => {
      let responseData = "";

      res.on("data", (chunk) => {
        responseData += chunk;
      });

      res.on("end", () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          console.log("[TTS] ESP32 voice request accepted.");
          resolve(responseData);
        } else {
          reject(
            new Error(
              `ESP32 TTS HTTP ${res.statusCode}: ${responseData}`
            )
          );
        }
      });
    });

    req.on("timeout", () => {
      req.destroy(new Error("ESP32 TTS request timed out"));
    });

    req.on("error", reject);

    req.end();
  });
}
// ============================================================
// FRONTEND
// ============================================================

const frontend = path.join(__dirname, "frontend");

app.use(express.static(frontend));

app.get("*", (req, res, next) => {
  if (req.path.startsWith("/api/")) {
    return next();
  }

  const index = path.join(frontend, "index.html");

  res.sendFile(index);
});

// ============================================================
// START
// ============================================================

async function start() {
  console.log("");
  console.log("=================================================");
  console.log("        MECHX4 AI SENTINEL COMMAND CENTER");
  console.log("=================================================");

  console.log(`[Backend] http://localhost:${PORT}`);

  console.log(`[Mode] ${CONFIG.demoMode ? "DEMO" : "REAL HARDWARE"}`);

  console.log(`[ESP32] ${CONFIG.esp32.host}:${CONFIG.esp32.port}`);

  console.log(`[Ollama] ${CONFIG.ollama.endpoint}`);

  console.log(`[Model] ${CONFIG.ollama.model}`);

  console.log(
    `[Vision] ${
      CONFIG.vision.enabled ? "ENABLED" : "DISABLED"
    } (${CONFIG.vision.source})`,
  );

  console.log(`[Authorized] ${[...AUTHORIZED_USERS].join(", ")}`);

  console.log("=================================================");

  // Telegram starts independently.
  try {
    telegram.initTelegram(async (message) => {
      return processCommand({
        source: "telegram",

        text: message,
      });
    });

    console.log("[Telegram] initialized");
  } catch (error) {
    console.error("[Telegram] initialization failed:", error.message);
  }

  app.listen(PORT, () => {
    console.log(`[Backend] listening on port ${PORT}`);
  });
}

start();
